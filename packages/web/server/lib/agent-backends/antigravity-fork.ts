import fs from 'node:fs/promises';
import { acpSession } from '@openchamber/sdk/conversations/antigravity';
import type { AcpConversation } from '@openchamber/sdk/agent-backends';
import { HISTORICAL_FORK_CACHE_NOTICE } from './conversation-storage.js';
import type { AntigravityOptions } from './antigravity.js';
import type { StoredConversation, createAntigravityStorage } from './antigravity-storage.js';
import { readAntigravityUsage } from './antigravity-usage.js';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AcpTurn } from '@openchamber/sdk/agent-backends';
import { turnDiffReferenceSchema } from '@openchamber/sdk/agent-backends';
import type { MessageRecord } from '@openchamber/sdk/conversations/http';
import type { ConversationStorage } from './conversation-storage.js';
import { createMessageId } from '../dispatch-results/runtime.js';
import { rewindAntigravityHistory } from './antigravity-history.js';

export const FORK_NOTICE = `<fork-notice>
This conversation is a fork of another conversation, copied up to the previous message. The original conversation keeps going on its own and may be active right now, as may other forks of it.
- Work started before the fork belongs to the original: background subagents, background shells, schedules, and follow-ups promised there. Their results and notifications go to the original, never here, and you can't continue those subagents. Don't wait for them, redo them, or report their results as yours; if it matters, check what already happened (files, git, PRs, CI).
- Files, repositories, branches and external services are shared with the original. Before changing something the original was working on (its uncommitted changes, branches, worktrees, PRs, deploys, messages), check its current state, and put work that diverges from it on a new branch or worktree.
- Otherwise work normally: new tasks need no extra checks, branches or questions.
- If it's unclear whether this fork or the original should do something, ask.
</fork-notice>`;

export function copyAntigravityDatabase(from: string, to: string, nativeID: string) {
  const source = new DatabaseSync(from, { readOnly: true });
  try { source.prepare('VACUUM INTO ?').run(to); } finally { source.close(); }
  const db = new DatabaseSync(to);
  try {
    const identity = z.object({ trajectory_id: z.string(), cascade_id: z.string() }).parse(db.prepare('SELECT trajectory_id, cascade_id FROM trajectory_meta').get());
    const trajectoryID = randomUUID();
    const replace = (value: Uint8Array) => Buffer.from(Buffer.from(value).toString('latin1').replaceAll(identity.trajectory_id, trajectoryID).replaceAll(identity.cascade_id, nativeID), 'latin1');
    db.prepare('UPDATE trajectory_meta SET trajectory_id = ?, cascade_id = ?').run(trajectoryID, nativeID);
    for (const [table, columns] of [
      ['steps', ['metadata', 'step_payload']],
      ['gen_metadata', ['data']],
      ['executor_metadata', ['data']],
      ['parent_references', ['data']],
      ['trajectory_metadata_blob', ['data']],
      ['battle_mode_infos', ['data']],
    ] as const) {
      for (const column of columns) {
        const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
        for (const row of db.prepare(`SELECT rowid AS row_id, ${column} AS data FROM ${table} WHERE ${column} IS NOT NULL`).iterate()) {
          update.run(replace(z.instanceof(Uint8Array).parse(row.data)), z.number().parse(row.row_id));
        }
      }
    }
  } finally { db.close(); }
}

export function copyAntigravityHistory(storage: ConversationStorage, from: string, to: string, nativePath: string, before?: string) {
  storage.copy(from, to);
  storage.session(to, db => {
    if (before) rewindAntigravityHistory(db, nativePath, before);
    const ids = new Map<string, string>();
    let timestamp = 0;
    for (const row of db.iterate('SELECT id, data FROM messages ORDER BY turn_sequence, ordinal')) {
      const record: MessageRecord = JSON.parse(z.string().parse(row.data));
      timestamp = Math.max(timestamp + 1, record.info.time.created);
      ids.set(z.string().parse(row.id), createMessageId(timestamp));
    }
    const remap = (id: string) => z.string().parse(ids.get(id));
    for (const row of db.iterate('SELECT data FROM turns ORDER BY sequence')) {
      const turn: AcpTurn = JSON.parse(z.string().parse(row.data));
      for (const input of turn.inputs) if (input.assistantID === `${input.id}_assistant`) ids.set(input.assistantID, `${remap(input.id)}_assistant`);
    }
    db.transaction(() => {
      db.run(`DELETE FROM context_inputs WHERE json_extract(data, '$.description') = 'Fork notice'
        OR json_extract(data, '$.metadata.senderID') IS NOT NULL OR json_extract(data, '$.metadata.source') = 'subagent'`);
      for (const row of db.iterate('SELECT id, sequence, data FROM turns ORDER BY sequence')) {
        const turn: AcpTurn = JSON.parse(z.string().parse(row.data));
        const originalID = turn.id;
        turn.id = remap(turn.id);
        turn.inputs = turn.inputs.map(input => ({ ...input, id: remap(input.id), assistantID: remap(input.assistantID), contextIDs: input.contextIDs.map(remap) }));
        if (turn.fileDiff) turn.fileDiff = { ...turn.fileDiff, turnID: turn.id };
        db.run('UPDATE turns SET session_id = ?, id = ?, summary = ?, data = ? WHERE id = ?', [to, turn.id, JSON.stringify(turn), JSON.stringify(turn), originalID]);

      }
      const records = db.all('SELECT data FROM messages ORDER BY turn_sequence, ordinal').map(row => {
        const record: MessageRecord = JSON.parse(z.string().parse(row.data));
        return storage.hydrate(to, record.info);
      });
      db.run('DELETE FROM messages');
      for (const record of records) {
        const messageID = remap(record.info.id);
        record.info = { ...record.info, id: messageID, sessionID: to };
        record.parts = record.parts.map(part => {
          const base = { ...part, id: `${messageID}_${part.id}`, messageID, sessionID: to };
          if (base.type !== 'tool' || base.state.status === 'pending') return base;
          const metadata = { ...base.state.metadata };
          if (metadata.openchamberTurnDiff) {
            const reference = turnDiffReferenceSchema.parse(metadata.openchamberTurnDiff);
            metadata.openchamberTurnDiff = z.record(z.string(), z.json()).parse({ ...reference, ...reference.turnID && { turnID: remap(reference.turnID) } });
          }
          return { ...base, state: { ...base.state, metadata: z.record(z.string(), z.json()).parse(metadata), ...base.state.status === 'completed' && base.state.attachments && { attachments: base.state.attachments.map(file => ({ ...file, id: `${messageID}_${file.id}`, sessionID: to, messageID })) } } };
        });
        storage.saveMessages([record]);
      }
    });
    storage.copyDiffs(from, to, ids);
    storage.outputs.fork(from, to, ids);
    if (!before) storage.copyMemory(from, to);
  });
}

export function forkNotice(session: StoredConversation) {
  return session.fork?.boundary?.type === 'before' ? FORK_NOTICE + '\n' + HISTORICAL_FORK_CACHE_NOTICE : FORK_NOTICE;
}

export function createAntigravityForks(
  options: AntigravityOptions,
  conversations: Map<string, StoredConversation>,
  usagePath: (session: Pick<StoredConversation, 'nativeID'>) => string,
) {
  async function discardFork(id: string, nativeID: string) {
    options.unregisterSession?.(id);
    conversations.delete(id);
    options.storage.remove(id);
    for (const suffix of ['', '-wal', '-shm', '-journal']) await fs.rm(usagePath({ nativeID }) + suffix, { force: true });
    options.storage.catalog.finishFork(id);
  }
  async function recover() {
    for (const fork of options.storage.catalog.interruptedForks('antigravity')) {
      try { await discardFork(fork.id, fork.nativeID); }
      catch (error) { console.warn('[conversations] Failed to discard interrupted fork', fork.id, error); }
    }
  }
  async function copy(
    history: ReturnType<typeof createAntigravityStorage>,
    source: StoredConversation,
    before?: string,
    metadata?: AcpConversation['metadata'],
    register?: (child: ReturnType<typeof acpSession>) => void,
  ) {
    const id = source.id;
    const nativeID = randomUUID();
    const now = Date.now();
    const session: StoredConversation = { id: `ses_ag_${randomUUID().replaceAll('-', '')}`, nativeID, directory: source.directory, title: source.title, created: now, updated: now, draft: false, config: structuredClone(source.config), metadata: structuredClone(source.metadata), forms: [], turns: [] };
    if (metadata) session.metadata = { ...session.metadata, ...metadata };
    const nativePath = usagePath(session);
    const last = history.messages(id, { limit: 1 }).items[0]?.info;
    session.fork = { sessionID: id, ...before ? { boundary: { type: 'before', messageID: before } } : last ? { boundary: { type: 'through', messageID: last.id } } : {} };
    const notice = { id: `msg_fork_notice_${session.id}`, text: forkNotice(session), description: 'Fork notice' };
    options.storage.catalog.beginFork(session.id, 'antigravity', session.directory, nativeID);
    try {
      copyAntigravityDatabase(usagePath(source), nativePath, nativeID);
      copyAntigravityHistory(options.storage, id, session.id, nativePath, before);
      session.turns = history.summaries(session.id);
      const usage = readAntigravityUsage(nativePath);
      if (usage) session.tokens = usage.sessionTokens;
      register?.(acpSession(session));
      history.save(session);
      conversations.set(session.id, session);
      options.registerSession?.(session.id);
      await options.initializeSession(session.id, session.directory, { id, directory: source.directory });
      options.runtime.stageContext(session.id, { ...notice, resume: false });
      options.storage.catalog.finishFork(session.id);
    } catch (error) {
      try { await discardFork(session.id, nativeID); }
      catch (cleanupError) {
        options.storage.catalog.abandonFork(session.id);
        throw new AggregateError([error, cleanupError], 'Failed to copy and discard fork', { cause: error });
      }
      throw error;
    }
    options.runtime.publish([{ type: 'message.updated', properties: { info: { ...notice, sessionID: session.id, role: 'synthetic', origin: 'host', time: { created: now } } } }], session.directory);
    options.publish({ type: 'forked', session, parentID: id });
    return session;
  }
  return { copy, recover };
}
