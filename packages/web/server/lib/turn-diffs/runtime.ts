import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type TurnDiffReference, type TurnDiffActionResult, fileNodeSchema } from '@openchamber/sdk/agent-backends';
import { isMissingFileError } from '../share-pages/file-errors.js';
import type { ConversationStorage } from '../agent-backends/conversation-storage.js';
import { applyRecordedChanges } from './apply.js';
import { readFileState } from './file-state.js';

export const turnContext = z.object({ sessionID: z.string().min(1), turnID: z.string().min(1), directory: z.string() });
const baselineSchema = z.object({ original: z.string(), existed: z.boolean(), error: z.string().optional(), beforeNode: fileNodeSchema.optional() });
const phaseSchema = baselineSchema.extend({ entryID: z.string(), pending: z.boolean().optional() });
const activeSchema = turnContext.extend({ version: z.literal(2), temporaryDirectory: z.string(), files: z.record(z.string(), phaseSchema) });
type Baseline = z.infer<typeof baselineSchema>;
type Turn = z.infer<typeof activeSchema>;
export type TurnContext = z.infer<typeof turnContext>;
export type FileMutationEffect = 'write' | 'remove' | 'create';
const displayPath = (file: string, directory: string) => {
  const relative = path.relative(directory, file);
  return relative.startsWith(`..${path.sep}`) || relative === '..' ? file : relative.split(path.sep).join('/');
};
const exists = async (file: string) => {
  try { await fs.lstat(file); return true; } catch (error) { if (isMissingFileError(error)) return false; throw error; }
};

const diffFile = async (baseline: Baseline, file: string, directory: string, empty: string, present: boolean) => {
  if (!baseline.existed && !present) return null;
  const after = present ? await readFileState(file) : undefined;
  let current = after?.path ?? empty;
  if (after?.node.kind === 'symlink') {
    current = `${baseline.original}.link`;
    await fs.writeFile(current, after.node.target, { mode: 0o600 });
  }
  const args = ['-c', 'core.quotePath=false', 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--text', '--no-color', '--unified=3', '--', baseline.original, current];
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn('git', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => code === 0 || (code === 1 && stderr.length === 0)
      ? resolve(Buffer.concat(stdout).toString('utf8'))
      : reject(new Error(Buffer.concat(stderr).toString('utf8') || `git diff exited ${code}`)));
  });
  if (!output && baseline.existed === present) return null;
  const display = displayPath(file, directory);
  const lines = output.split('\n');
  const firstHunk = lines.findIndex((line) => line.startsWith('@@ '));
  const body = firstHunk === -1 ? '' : lines.slice(firstHunk).join('\n');
  const additions = body.split('\n').filter((line) => line.startsWith('+')).length;
  const deletions = body.split('\n').filter((line) => line.startsWith('-')).length;
  const status: 'added' | 'deleted' | 'modified' = !baseline.existed ? 'added' : !present ? 'deleted' : 'modified';
  const oldPath = baseline.existed ? `a/${display}` : '/dev/null';
  const newPath = present ? `b/${display}` : '/dev/null';
  return { file: display, status, patch: `diff --git a/${display} b/${display}\n--- ${oldPath}\n+++ ${newPath}\n${body}`, additions, deletions,
    ...baseline.beforeNode && { beforeNode: baseline.beforeNode }, ...after && { afterNode: after.node } };
};

export function createTurnDiffRuntime(dataDir: string, storage: ConversationStorage, isWorking: (sessionID: string) => boolean) {
  const root = path.join(dataDir, 'turn-diffs');
  const active = new Map<string, TurnContext>();
  const turns = new Map<string, Turn>();
  const queues = new Map<string, Promise<unknown>>();
  const pending = new Map<string, Set<Promise<void>>>();
  const sessionPath = (sessionID: string) => path.join(root, encodeURIComponent(sessionID));
  const activePath = (context: TurnContext) => path.join(sessionPath(context.sessionID), 'active', encodeURIComponent(context.turnID));
  const key = (context: TurnContext) => JSON.stringify([context.sessionID, context.turnID]);
  const serial = <Value>(sessionID: string, run: () => Promise<Value>) => {
    const next = (queues.get(sessionID) ?? Promise.resolve()).catch(() => {}).then(run);
    queues.set(sessionID, next);
    void next.finally(() => { if (queues.get(sessionID) === next) queues.delete(sessionID); }).catch(() => {});
    return next;
  };
  const saveManifest = async (turn: Turn) => {
    await fs.writeFile(path.join(activePath(turn), 'manifest.json'), JSON.stringify(turn), { mode: 0o600 });
  };
  const load = async (context: TurnContext) => {
    const cached = turns.get(key(context));
    if (cached) return cached;
    const temporaryDirectory = path.join(activePath(context), 'originals');
    await fs.mkdir(temporaryDirectory, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(temporaryDirectory, 'empty'), '', { mode: 0o600 });
    let turn: Turn;
    try {
      const data = JSON.parse(await fs.readFile(path.join(activePath(context), 'manifest.json'), 'utf8'));
      if (data.version === undefined) {
        const legacy = turnContext.extend({ temporaryDirectory: z.string(), files: z.record(z.string(), baselineSchema), dirty: z.boolean().optional(),
          operations: z.record(z.string(), baselineSchema.extend({ operationID: z.string(), closed: z.boolean() })).optional() }).parse(data);
        const saved = storage.diff(context.sessionID, context.turnID, false);
        const files: Turn['files'] = {};
        for (const [file, baseline] of Object.entries(legacy.files)) {
          const operation = legacy.operations?.[file];
          if (operation?.closed) continue;
          files[file] = { ...(operation ?? baseline), entryID: operation?.operationID ?? saved?.entries.find(entry => entry.file === displayPath(file, legacy.directory))?.entryID ?? randomUUID(), pending: legacy.dirty };
        }
        turn = { ...context, version: 2, temporaryDirectory: legacy.temporaryDirectory, files };
        await saveManifest(turn);
      } else turn = activeSchema.parse(data);
    }
    catch (error) { if (!isMissingFileError(error)) throw error; turn = { ...context, version: 2, temporaryDirectory, files: {} }; }
    turns.set(key(context), turn);
    return turn;
  };
  const savePhase = async (turn: Turn, file: string, phase: z.infer<typeof phaseSchema>, present: boolean, messageID: string) => {
    try {
      if (phase.error) throw new Error(phase.error);
      const diff = await diffFile(phase, file, turn.directory, path.join(turn.temporaryDirectory, 'empty'), present);
      if (diff) storage.saveEntry(turn.sessionID, turn.turnID, { ...diff, entryID: phase.entryID }, messageID);
      else storage.removeEntry(turn.sessionID, turn.turnID, phase.entryID, messageID);
    } catch (error) {
      storage.saveEntry(turn.sessionID, turn.turnID, { file: displayPath(file, turn.directory), entryID: phase.entryID,
        status: 'modified', error: error instanceof Error ? error.message : String(error) }, messageID);
    }
  };
  return {
    current: (sessionID: string) => active.get(sessionID),
    begin: (context: TurnContext) => serial(context.sessionID, async () => {
      active.set(context.sessionID, context);
      if (storage.beginDiff(context.sessionID, context.turnID, context.directory)) storage.retainDiffs(context.sessionID);
    }),
    record: (context: TurnContext & { messageID: string }, requestedFile: string, effect: FileMutationEffect, apply: () => Promise<void>) => {
      const work = (async () => {
      const file = effect === 'write' && (await readFileState(requestedFile))?.node.kind === 'symlink' ? await fs.realpath(requestedFile) : requestedFile;
      const { turn, phase } = await serial(context.sessionID, async () => {
        const turn = await load(context);
        const previous = turn.files[file];
        if (previous && effect === 'remove') {
          await savePhase(turn, file, previous, await exists(file), context.messageID);
          delete turn.files[file];
        }
        let phase = turn.files[file];
        if (!phase) {
          const entryID = randomUUID();
          const original = path.join(turn.temporaryDirectory, entryID);
          phase = { entryID, original, existed: false };
          try {
            const before = effect === 'create' ? undefined : await readFileState(file);
            if (!before) await fs.writeFile(original, '', { mode: 0o600 });
            else {
              phase.beforeNode = before.node;
              phase.existed = true;
              if (before.node.kind === 'symlink') await fs.writeFile(original, before.node.target, { mode: 0o600 });
              else { await fs.copyFile(file, original); await fs.chmod(original, 0o600); }
            }
          } catch (error) {
            if (isMissingFileError(error)) await fs.writeFile(original, '', { mode: 0o600 });
            else phase.error = error instanceof Error ? error.message : String(error);
          }
          turn.files[file] = phase;
          storage.beginEntry(context.sessionID, context.turnID, entryID, context.messageID);
        }
        phase.pending = true;
        await saveManifest(turn);
        return { turn, phase };
      });
      let applied = false;
      try { await apply(); applied = true; }
      finally {
        await serial(context.sessionID, async () => {
          const present = applied && effect === 'remove' ? false : !applied && effect === 'create' ? false : await exists(file);
          await savePhase(turn, file, phase, present, context.messageID);
          phase.pending = false;
          if (!present) delete turn.files[file];
          await saveManifest(turn);
        });
      }
      })();
      const calls = pending.get(context.sessionID) ?? new Set<Promise<void>>();
      calls.add(work);
      pending.set(context.sessionID, calls);
      void work.finally(() => { calls.delete(work); if (!calls.size) pending.delete(context.sessionID); }).catch(() => {});
      return work;
    },
    reference: (sessionID: string, turnID: string): TurnDiffReference => {
      const record = storage.diffReference(sessionID, turnID);
      return record ? { turnID, revision: z.number().parse(record.revision) } : { turnID, error: 'Turn diff is unavailable' };
    },
    read: (sessionID: string, turnID: string) => serial(sessionID, async () => {
      const record = storage.diff(sessionID, turnID, false);
      if (!record) return { version: 2 as const, sessionID, turnID, sequence: 0, entries: [], unavailable: true };
      const reply = storage.latestReplyDiffs(sessionID);
      const latest = reply.at(-1);
      const actionable = !isWorking(sessionID) && latest !== undefined && reply.includes(turnID);
      return { ...record, ...actionable && { action: storage.diffUndone(sessionID, latest) ? 'reapply' as const : 'undo' as const } };
    }),
    entry: (sessionID: string, turnID: string, entryID: string) => serial(sessionID, async () => storage.diffEntry(sessionID, turnID, entryID)),
    apply: (sessionID: string, turnID: string, action: 'undo' | 'reapply'): Promise<TurnDiffActionResult> => serial(sessionID, async () => {
      if (isWorking(sessionID)) return { status: 'busy', files: [] };
      const reply = storage.latestReplyDiffs(sessionID);
      const latest = reply.at(-1);
      if (latest === undefined) return { status: 'unavailable', files: [] };
      const start = reply.indexOf(turnID);
      if (start === -1) return { status: 'not-latest', files: [] };
      const records: Parameters<typeof applyRecordedChanges>[0] = [];
      for (const turnID of reply.slice(start)) {
        const record = storage.diff(sessionID, turnID);
        if (!record?.directory || record.error) return { status: 'unavailable', files: [] };
        records.push({ ...record, directory: record.directory });
      }
      records.sort((a, b) => a.sequence - b.sequence);
      const result = await applyRecordedChanges(records, action);
      if (result.status === 'success') storage.setDiffUndone(sessionID, latest, action === 'undo');
      return result;
    }),
    finish: async (sessionID: string) => {
      const names = await serial(sessionID, async () => {
        active.delete(sessionID);
        const directory = path.join(sessionPath(sessionID), 'active');
        return await exists(directory) ? await fs.readdir(directory) : [];
      });
      await Promise.allSettled(pending.get(sessionID) ?? []);
      await serial(sessionID, async () => {
        storage.retainDiffs(sessionID);
        for (const name of names) {
          const manifest = path.join(sessionPath(sessionID), 'active', name, 'manifest.json');
          const turnID = decodeURIComponent(name);
          const stored = await load(turnContext.parse({ sessionID, turnID, directory: storage.diff(sessionID, turnID, false)?.directory }));
          if (Object.values(stored.files).some(phase => phase.pending) || storage.diff(sessionID, stored.turnID, false)?.entries.some(entry => entry.error)) continue;
          await fs.rm(path.dirname(manifest), { recursive: true });
          turns.delete(key(stored));
        }
      });
    },
    remove: (sessionID: string) => serial(sessionID, async () => {
      active.delete(sessionID);
      for (const [id, turn] of turns) if (turn.sessionID === sessionID) turns.delete(id);
      await fs.rm(sessionPath(sessionID), { recursive: true, force: true });
      storage.clearDiffs(sessionID);
    }),
    close: async () => { await Promise.allSettled([...pending.values()].flatMap(calls => [...calls])); await Promise.allSettled(queues.values()); },
  };
}
