import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { MessageListOptions, MessagePage, MessageRecord } from '@openchamber/sdk/conversations/http';
import { loadSqliteOpener } from '../message-search/sqlite.js';
import type { SqliteConnection } from '../message-search/sqlite.js';
import { migrateConversationStorage } from './conversation-storage-migration.js';
import { createConversationIndex } from './conversation-index.js';
import { createToolOutputFiles } from './tool-output-files.js';
import { createPatchDrafts } from '../agent-file/patch-drafts.js';
import { createSessionMemory } from '../agent-command/src/session-memory.js';
import { initializeMessages, messageTransaction, readMessage, readMessageInfo, readPart, replaceMessageParts, saveMessageInfo, savePart } from './conversation-messages.js';
import { readPartPatches } from './conversation-patches.js';
import { shellScriptPart } from '../opencode/message-shells.js';
import type { Part } from '@openchamber/sdk/conversations/model';
import { initializeDiffRetention, retainDiffBodies } from './diff-retention.js';
import { initializeFileHistory, saveFileTurn, saveFileEntry, writeFileVersion, readFileTurn, readFileEntry, type FileHistoryRecord, type FileHistoryEntry } from './file-history.js';

const messageCursor = z.object({ id: z.string(), order: z.enum(['asc', 'desc']), direction: z.literal('next') });

export const HISTORICAL_FORK_CACHE_NOTICE = 'This fork starts at an earlier message. Code Mode cache values were not copied. Ignore inherited store listings and rebuild missing data from the original inputs or archives.';

export function createConversationStorage(dataDir: string) {
  const directory = path.join(dataDir, 'conversations');
  const sessions = path.join(directory, 'sessions');
  fs.mkdirSync(sessions, { recursive: true, mode: 0o700 });
  const open = loadSqliteOpener();
  if (!open) throw new Error('SQLite is unavailable');
  const index = open(path.join(directory, 'index.sqlite'));
  index.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, backend_id TEXT NOT NULL, data TEXT NOT NULL)');
  const catalog = createConversationIndex(index);
  const outputs = createToolOutputFiles(directory, index);
  const patchDrafts = createPatchDrafts(directory, index);
  const memory = createSessionMemory(index);
  const connections = new Map<string, SqliteConnection>();
  const file = (id: string) => path.join(sessions, `${encodeURIComponent(id)}.sqlite`);
  const closeSession = (id: string) => { connections.get(id)?.close(); connections.delete(id); };
  const session = <Value>(id: string, work: (db: SqliteConnection) => Value): Value => {
    let db = connections.get(id);
    if (!db) {
      if (connections.size === 5) closeSession(String(connections.keys().next().value));
      db = open(file(id));
      fs.chmodSync(file(id), 0o600);
      db.exec(`PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS messages (
          session_id TEXT NOT NULL, id TEXT NOT NULL, turn_sequence INTEGER NOT NULL,
          ordinal INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(session_id, id)
        );
        CREATE INDEX IF NOT EXISTS message_order ON messages(session_id, turn_sequence, ordinal);
        CREATE TABLE IF NOT EXISTS turns (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
          id TEXT NOT NULL, model_id TEXT NOT NULL, summary TEXT NOT NULL, data TEXT NOT NULL,
          UNIQUE(session_id, id)
        );
        CREATE INDEX IF NOT EXISTS turn_model ON turns(session_id, model_id, sequence);
        CREATE TABLE IF NOT EXISTS agy_instruction_state (input_index INTEGER PRIMARY KEY, hashes TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS context_inputs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS patch_contents (id TEXT PRIMARY KEY, data BLOB NOT NULL);`);
      initializeMessages(db);
      initializeFileHistory(db);
      initializeDiffRetention(db);
    }
    connections.delete(id);
    connections.set(id, db);
    return work(db);
  };
  const readSession = <Value>(id: string, work: (db: SqliteConnection) => Value): Value | undefined => fs.existsSync(file(id)) ? session(id, work) : undefined;
  const runningTransfers = new Set<string>();
  const storage = {
    runningTransfers,
    unfinishedTransfer(id: string) {
      const row = readSession(id, db => db.get(`SELECT ordinal, data FROM (
        SELECT ordinal, data FROM messages WHERE session_id = ? AND turn_sequence = 0 ORDER BY ordinal DESC LIMIT 1
      ) WHERE json_extract(data, '$.info.status') IN ('running', 'failed')`, [id]));
      if (!row) return;
      const { info }: MessageRecord = JSON.parse(z.string().parse(row.data));
      if (info.role === 'compaction' && info.metadata?.transferredFrom && !info.metadata.openchamberImported) {
        return { info, ordinal: z.number().parse(row.ordinal) };
      }
    },
    index,
    outputs,
    patchDrafts,
    memory,
    catalog,
    session,
    readSession,
    copyMemory(from: string, to: string) {
      index.run('INSERT INTO session_store(session_id, key, description, bytes, value, used) SELECT ?, key, description, bytes, value, used FROM session_store WHERE session_id = ?', [to, from]);
    },
    hasImportedHistory(id: string) {
      return Boolean(readSession(id, db => db.get('SELECT 1 FROM messages WHERE turn_sequence = 0 LIMIT 1')));
    },
    isImported(id: string, messageID: string) {
      return Boolean(readSession(id, db => db.get('SELECT 1 FROM messages WHERE turn_sequence = 0 AND id = ?', [messageID])));
    },
    importedUsers(id: string) {
      return Number(readSession(id, db => db.get("SELECT count(*) AS n FROM messages WHERE turn_sequence = 0 AND json_extract(data, '$.info.role') = 'user'")?.n) ?? 0);
    },
    copy(from: string, to: string) { session(from, db => db.run('VACUUM INTO ?', [file(to)])); },
    saveMessages(records: MessageRecord[], sequence?: number, offset = 0) {
      for (const [ordinal, record] of records.entries()) session(record.info.sessionID, db => messageTransaction(db, () => {
        saveMessageInfo(db, record.info, sequence, sequence === undefined ? 0 : offset + ordinal);
        replaceMessageParts(db, record.info, record.parts);
      }));
    },
    messageInfo(id: string, messageID: string) { return readSession(id, db => readMessageInfo(db, messageID)); },
    saveInfo(info: MessageRecord['info']) { session(info.sessionID, db => saveMessageInfo(db, info)); },
    part(id: string, messageID: string, partID: string) { return readSession(id, db => readPart(db, messageID, partID)); },
    displayPart(id: string, messageID: string, partID: string) {
      return readSession(id, db => {
        const part = readPart(db, messageID, partID);
        return part && shellScriptPart(readPartPatches(db, part, false));
      });
    },
    toolPart(id: string, messageID: string, callID: string, tool: string): Part | undefined {
      const row = readSession(id, db => db.get("SELECT data FROM message_parts WHERE message_id = ? AND json_extract(data, '$.callID') = ? AND json_extract(data, '$.tool') = ? ORDER BY ordinal LIMIT 1", [messageID, callID, tool]));
      return row ? JSON.parse(z.string().parse(row.data)) : undefined;
    },
    savePart(part: Part) { session(part.sessionID, db => savePart(db, part)); outputs.archive(part); },
    replaceParts(info: MessageRecord['info'], parts: Part[]) { session(info.sessionID, db => replaceMessageParts(db, info, parts)); parts.forEach(outputs.archive); },
    appendDelta(id: string, messageID: string, partID: string, delta: string) {
      session(id, db => db.run('INSERT INTO message_deltas(message_id, part_id, delta) VALUES (?, ?, ?)', [messageID, partID, delta]));
    },
    messageTail(id: string, messageID: string) {
      return readSession(id, db => {
        const info = readMessageInfo(db, messageID);
        if (!info) return undefined;
        const last = db.get("SELECT id, json_extract(data, '$.type') AS type FROM message_parts WHERE message_id = ? ORDER BY ordinal DESC LIMIT 1", [messageID]);
        return { info, partCount: Number(db.get('SELECT COUNT(*) AS count FROM message_parts WHERE message_id = ?', [messageID])?.count), lastPart: last ? { id: z.string().parse(last.id), type: z.string().parse(last.type) } : undefined };
      });
    },
    message(id: string, messageID: string, whole = true): MessageRecord | undefined {
      return readSession(id, db => { const info = readMessageInfo(db, messageID); return info && readMessage(db, info, whole); });
    },
    hydrate(id: string, info: MessageRecord['info'], whole = true): MessageRecord {
      if (info.role === 'compaction' && info.status === 'running' && info.metadata?.transferredFrom && !runningTransfers.has(id)) {
        info = { ...info, status: 'failed', error: { type: 'TransferInterrupted', message: 'Summary generation was interrupted.' } };
      }
      return session(id, db => readMessage(db, info, whole));
    },
    messages(id: string, input: MessageListOptions, importedOnly = false): MessagePage {
      const position = input.cursor ? messageCursor.parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString())) : undefined;
      const order = position?.order ?? input.order ?? 'desc';
      const direction = order === 'asc' ? 'ASC' : 'DESC';
      const comparison = order === 'asc' ? '>' : '<';
      const anchor = position ? `AND (turn_sequence, ordinal) ${comparison} (SELECT turn_sequence, ordinal FROM messages WHERE session_id = ? AND id = ?)` : '';
      const limit = input.limit ?? 100;
      const rows = readSession(id, db => db.all(`SELECT data FROM messages WHERE session_id = ? ${importedOnly ? 'AND turn_sequence = 0' : ''} ${anchor}
        ORDER BY turn_sequence ${direction}, ordinal ${direction} LIMIT ?`,
      [id, ...position ? [id, position.id] : [], limit + 1])) ?? [];
      const items: MessageRecord[] = rows.slice(0, limit).map(row => {
        const record: MessageRecord = JSON.parse(z.string().parse(row.data));
        const message = storage.hydrate(id, record.info, false);
        if (input.partShells) message.parts = message.parts.map(shellScriptPart);
        return message;
      });
      const last = items.at(-1);
      return { items, cursor: last && rows.length > items.length ? { next: Buffer.from(JSON.stringify({ id: last.info.id, order, direction: 'next' })).toString('base64url') } : {} };
    },
    clearMessages(id: string) { session(id, db => db.run('DELETE FROM messages')); },
    beginDiff(id: string, turnID: string, directory: string) {
      return session(id, db => Boolean(db.get('INSERT INTO file_turns(turn_id, directory, revision) VALUES (?, ?, 0) ON CONFLICT(turn_id) DO NOTHING RETURNING sequence', [turnID, directory])));
    },
    saveDiff(record: FileHistoryRecord) { session(record.sessionID, db => db.transaction(() => saveFileTurn(db, record))); },
    beginEntry(id: string, turnID: string, entryID: string, messageID: string) { session(id, db => writeFileVersion(db, turnID, entryID, messageID, null)); },
    saveEntry(id: string, turnID: string, entry: FileHistoryEntry, messageID: string) { session(id, db => saveFileEntry(db, turnID, entry, messageID)); },
    removeEntry(id: string, turnID: string, entryID: string, messageID: string) {
      session(id, db => {
        writeFileVersion(db, turnID, entryID, messageID, null);
        db.run('UPDATE file_turns SET revision = revision + 1 WHERE turn_id = ?', [turnID]);
      });
    },
    retainDiffs(id: string) { session(id, db => db.transaction(() => retainDiffBodies(db))); },
    diff(id: string, turnID: string, whole = true) { return readSession(id, db => readFileTurn(db, id, turnID, whole)); },
    diffReference(id: string, turnID: string) { return readSession(id, db => db.get('SELECT revision FROM file_turns WHERE turn_id = ?', [turnID])); },
    diffEntry(id: string, turnID: string, entryID: string) { return readSession(id, db => readFileEntry(db, turnID, entryID)); },
    latestReplyDiffs(id: string) {
      return readSession(id, db => db.all(`SELECT turn_id FROM file_turns WHERE sequence >= (
        SELECT file_turns.sequence FROM file_turns JOIN messages ON messages.id = file_turns.turn_id
        WHERE json_extract(messages.data, '$.info.role') != 'user'
          OR EXISTS (SELECT 1 FROM message_parts WHERE message_id = messages.id)
        ORDER BY file_turns.sequence DESC LIMIT 1
      ) ORDER BY sequence`).map(row => z.string().parse(row.turn_id))) ?? [];
    },
    diffUndone(id: string, turnID: string) { return readSession(id, db => db.get('SELECT undone FROM file_actions WHERE turn_id = ?', [turnID])?.undone === 1) ?? false; },
    setDiffUndone(id: string, turnID: string, undone: boolean) { session(id, db => db.run('INSERT INTO file_actions(turn_id, undone) VALUES (?, ?) ON CONFLICT(turn_id) DO UPDATE SET undone = excluded.undone', [turnID, Number(undone)])); },
    copyDiffs(from: string, to: string, identities: ReadonlyMap<string, string>) {
      readSession(from, () => session(to, db => {
        db.run('ATTACH DATABASE ? AS file_source', [file(from)]);
        try {
          db.transaction(() => {
            db.exec('DELETE FROM file_changes; DELETE FROM file_turns; DELETE FROM file_actions');
            for (const row of db.iterate('SELECT * FROM file_source.file_turns ORDER BY sequence')) {
              const turnID = identities.get(z.string().parse(row.turn_id));
              if (turnID === undefined) continue;
              db.run('INSERT INTO file_turns(turn_id, directory, revision, error) VALUES (?, ?, ?, ?)', [turnID, z.string().parse(row.directory), z.number().parse(row.revision), z.string().nullable().parse(row.error)]);
              for (const entry of db.iterate('SELECT * FROM file_source.file_changes WHERE turn_id = ? ORDER BY sequence', [z.string().parse(row.turn_id)])) {
                const messageID = identities.get(z.string().parse(entry.message_id));
                if (messageID !== undefined) db.run('INSERT INTO file_changes(entry_id, turn_id, message_id, position, data) VALUES (?, ?, ?, ?, ?)', [z.string().parse(entry.entry_id), turnID, messageID, z.number().parse(entry.position), z.string().nullable().parse(entry.data)]);
              }
            }
            db.exec("INSERT OR IGNORE INTO patch_contents(id, data) SELECT id, data FROM file_source.patch_contents WHERE id IN (SELECT json_extract(data, '$.patchRef') FROM file_changes)");
            retainDiffBodies(db);
          });
        } finally { db.exec('DETACH DATABASE file_source'); }
      }));
    },
    clearDiffs(id: string) { readSession(id, db => db.exec('DELETE FROM file_changes; DELETE FROM file_turns; DELETE FROM file_actions')); },
    rename(from: string, to: string) {
      outputs.rename(from, to);
      patchDrafts.rename(from, to);
      memory.rename(from, to);
      closeSession(from);
      if (fs.existsSync(file(from))) {
        fs.renameSync(file(from), file(to));
        session(to, db => db.transaction(() => {
          db.run('UPDATE turns SET session_id = ?', [to]);
          db.run('UPDATE messages SET session_id = ?', [to]);
        }));
      }
      index.run("UPDATE sessions SET id = ?, data = json_set(data, '$.id', ?) WHERE id = ?", [to, to, from]);
      index.run("UPDATE conversations SET id = ?, data = json_set(data, '$.id', ?) WHERE id = ?", [to, to, from]);
    },
    remove(id: string) {
      closeSession(id);
      outputs.remove(id);
      patchDrafts.remove(id);
      memory.clear(id);
      fs.rmSync(file(id), { force: true });
      if (catalog.copyingFork(id)) {
        for (const suffix of ['-wal', '-shm', '-journal']) fs.rmSync(file(id) + suffix, { force: true });
      }
      fs.rmSync(path.join(dataDir, 'tool-activity', `${id}.jsonl`), { force: true });
      index.run('DELETE FROM sessions WHERE id = ?', [id]);
      index.run('DELETE FROM conversations WHERE id = ?', [id]);
    },
    close() { for (const db of connections.values()) db.close(); connections.clear(); index.close(); },
  };
  migrateConversationStorage(dataDir, open, storage);
  return storage;
}
export type ConversationStorage = ReturnType<typeof createConversationStorage>;
