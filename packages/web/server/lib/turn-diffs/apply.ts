import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { recordedTurnDiffSchema, TurnDiffActionResult, FileNode } from '@openchamber/sdk/agent-backends';
import type { z } from 'zod';
import { isMissingFileError } from '../share-pages/file-errors.js';
import { readFileState } from './file-state.js';

type Record = z.infer<typeof recordedTurnDiffSchema> & { directory: string };
type Target = { slot: string; initial: Awaited<ReturnType<typeof readFileState>>; output: string; node: FileNode | undefined };

async function optionalContents(file: string) {
  try { return await fs.readFile(file); }
  catch (error) { if (isMissingFileError(error)) return undefined; throw error; }
}

async function applyPatch(directory: string, patch: string, reverse: boolean) {
  return new Promise<boolean>((resolve, reject) => {
    const child = spawn('git', ['apply', ...reverse ? ['--reverse'] : [], '--whitespace=nowarn', '-'], { cwd: directory, stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    const errors: Buffer[] = [];
    child.stderr.on('data', chunk => errors.push(chunk));
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', code => code === 0 || code === 1 ? resolve(code === 0) : reject(new Error(Buffer.concat(errors).toString('utf8') || `git apply exited ${code}`)));
    child.stdin.end(patch);
  });
}

export async function applyRecordedChanges(records: Record[], action: 'undo' | 'reapply'): Promise<TurnDiffActionResult> {
  const entries: Array<Record['entries'][number] & { absolute: string; patch: string }> = [];
  const unavailable: string[] = [];
  for (const record of records) for (const entry of record.entries) {
    if (entry.patch === undefined || entry.patchOmitted || entry.error
      || (entry.status === 'deleted' && !entry.beforeNode) || (entry.status === 'added' && !entry.afterNode)) unavailable.push(entry.file);
    else entries.push({ ...entry, patch: entry.patch, absolute: path.resolve(record.directory, entry.file) });
  }
  if (unavailable.length || entries.length === 0) return { status: 'unavailable', files: unavailable };
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-file-action-'));
  const files = new Map<string, Target>();
  try {
    const operations: Array<(typeof entries)[number] & { target: Target }> = [];
    for (const entry of entries) {
      const initial = await readFileState(entry.absolute);
      const identity = initial?.identity ?? entry.absolute;
      let target = files.get(identity);
      if (!target) {
        const contents = initial?.node.kind === 'symlink' ? initial.node.target : await optionalContents(entry.absolute);
        target = { slot: String(files.size), initial, output: initial?.path ?? entry.absolute, node: initial?.node };
        files.set(identity, target);
        if (contents !== undefined) await fs.writeFile(path.join(directory, target.slot), contents);
      }
      operations.push({ ...entry, target });
    }
    const conflicts = new Set<Target>();
    for (const entry of action === 'undo' ? operations.toReversed() : operations) {
      if (conflicts.has(entry.target)) continue;
      const { target, patch } = entry;
      const { slot } = target;
      const hunk = patch.search(/^@@ /m);
      const mode = entry.status === 'added' ? 'new file mode 100644\n' : entry.status === 'deleted' ? 'deleted file mode 100644\n' : '';
      const body = hunk < 0 ? '' : patch.slice(hunk);
      const input = `diff --git a/${slot} b/${slot}\n${mode}--- ${entry.status === 'added' ? '/dev/null' : `a/${slot}`}\n+++ ${entry.status === 'deleted' ? '/dev/null' : `b/${slot}`}\n${body}`;
      if (!await applyPatch(directory, input, action === 'undo')) conflicts.add(target);
      else if (entry.status !== 'modified') {
        target.node = action === 'undo' ? entry.beforeNode : entry.afterNode;
        target.output = entry.absolute;
      }
      else if (target.node?.kind === 'symlink') target.node = action === 'undo' ? entry.beforeNode : entry.afterNode;
    }
    if (conflicts.size) return { status: 'conflict', files: [...new Set(operations.filter(entry => conflicts.has(entry.target)).map(entry => entry.file))] };
    for (const { slot, initial, output, node } of files.values()) {
      if (!node) {
        if (initial) await fs.unlink(initial.path);
      } else {
        const contents = await fs.readFile(path.join(directory, slot));
        await fs.mkdir(path.dirname(output), { recursive: true });
        if (initial?.node.kind === 'symlink' || (initial && node.kind === 'symlink')) await fs.unlink(initial.path);
        if (node.kind === 'symlink') await fs.symlink(contents.toString('utf8'), output);
        else {
          if (initial?.node.kind === 'file' && path.basename(initial.path) !== path.basename(output)) await fs.rename(initial.path, output);
          await fs.writeFile(output, contents, { mode: node.mode });
          await fs.chmod(output, node.mode);
        }
      }
    }
    return { status: 'success', action: action === 'undo' ? 'reapply' : 'undo' };
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}
