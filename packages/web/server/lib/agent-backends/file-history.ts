import { z } from 'zod';
import { recordedTurnDiffSchema } from '@openchamber/sdk/agent-backends';
import type { SqliteConnection } from '../message-search/sqlite.js';
import { patchFilesSchema, storePatches, readPatches } from './conversation-patches.js';

type TurnRecord = z.infer<typeof recordedTurnDiffSchema>;
export type FileHistoryEntry = TurnRecord['entries'][number];
export type FileHistoryRecord = Omit<TurnRecord, 'sequence'>;

export function saveFileTurn(db: SqliteConnection, record: FileHistoryRecord) {
  db.run('INSERT INTO file_turns(turn_id, directory, revision, error) VALUES (?, ?, ?, ?) ON CONFLICT(turn_id) DO UPDATE SET revision = excluded.revision, error = excluded.error', [record.turnID, record.directory ?? '', record.revision ?? 0, record.error ?? null]);
  db.run('DELETE FROM file_changes WHERE turn_id = ?', [record.turnID]);
  for (const entry of record.entries) saveFileEntry(db, record.turnID, entry, record.turnID);
  db.run('UPDATE file_turns SET revision = ? WHERE turn_id = ?', [record.revision ?? 0, record.turnID]);
}

export function saveFileEntry(db: SqliteConnection, turnID: string, entry: FileHistoryEntry, messageID: string) {
  const stored = storePatches(db, patchFilesSchema.parse([entry]))[0];
  writeFileVersion(db, turnID, entry.entryID, messageID, JSON.stringify(stored));
  db.run('UPDATE file_turns SET revision = revision + 1 WHERE turn_id = ?', [turnID]);
}

export function writeFileVersion(db: SqliteConnection, turnID: string, entryID: string, messageID: string, data: string | null) {
  db.run('INSERT INTO file_changes(entry_id, turn_id, message_id, position, data) VALUES (?, ?, ?, COALESCE((SELECT MIN(position) FROM file_changes WHERE entry_id = ?), (SELECT COALESCE(MAX(position), 0) + 1 FROM file_changes WHERE turn_id = ?)), ?) ON CONFLICT(entry_id, message_id) DO UPDATE SET data = excluded.data, sequence = excluded.sequence', [entryID, turnID, messageID, entryID, turnID, data]);
}

export function readFileTurn(db: SqliteConnection, sessionID: string, turnID: string, whole: boolean) {
  const row = db.get('SELECT * FROM file_turns WHERE turn_id = ?', [turnID]);
  if (!row) return undefined;
  const entries = patchFilesSchema.parse(db.all('SELECT data FROM file_changes WHERE sequence IN (SELECT MAX(sequence) FROM file_changes WHERE turn_id = ? GROUP BY entry_id) AND data IS NOT NULL ORDER BY position', [turnID]).map(item => JSON.parse(z.string().parse(item.data))));
  return recordedTurnDiffSchema.parse({ version: 2, sessionID, turnID, sequence: row.sequence, revision: row.revision, directory: row.directory, ...row.error !== null && { error: row.error }, entries: whole ? readPatches(db, entries) : entries });
}

export function readFileEntry(db: SqliteConnection, turnID: string, entryID: string) {
  const row = db.get('SELECT data FROM file_changes WHERE turn_id = ? AND entry_id = ? ORDER BY sequence DESC LIMIT 1', [turnID, entryID]);
  return row?.data ? readPatches(db, patchFilesSchema.parse([JSON.parse(z.string().parse(row.data))]))[0] : undefined;
}

export function initializeFileHistory(db: SqliteConnection) {
  db.exec('CREATE TABLE IF NOT EXISTS file_actions (turn_id TEXT PRIMARY KEY, undone INTEGER NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS file_turns (sequence INTEGER PRIMARY KEY AUTOINCREMENT, turn_id TEXT NOT NULL UNIQUE, directory TEXT NOT NULL, revision INTEGER NOT NULL, error TEXT); CREATE TABLE IF NOT EXISTS file_changes (sequence INTEGER PRIMARY KEY AUTOINCREMENT, entry_id TEXT NOT NULL, turn_id TEXT NOT NULL, message_id TEXT NOT NULL, position INTEGER NOT NULL, data TEXT, UNIQUE(entry_id, message_id)); CREATE INDEX IF NOT EXISTS file_change_turn ON file_changes(turn_id, position)');
  if (!db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'turn_diffs'")) return;
  db.transaction(() => {
    for (const row of db.all("SELECT data FROM turn_diffs ORDER BY COALESCE(json_extract(data, '$.startedAt'), 0), rowid")) {
      const legacy = z.object({ sessionID: z.string(), turnID: z.string(), revision: z.number().optional(), directory: z.string().optional(), error: z.string().optional(), files: patchFilesSchema.optional(), operations: patchFilesSchema.optional() }).parse(JSON.parse(z.string().parse(row.data)));
      const groups = new Map<string, z.infer<typeof patchFilesSchema>>();
      for (const entry of legacy.operations ?? []) {
        const file = z.string().parse(entry.file);
        const group = groups.get(file) ?? [];
        group.push(entry);
        groups.set(file, group);
      }
      const entries = [];
      for (const file of legacy.files ?? []) {
        const path = z.string().parse(file.file);
        const group = groups.get(path);
        entries.push(...group && group.length > 1 ? group : [{ ...file, ...group?.[0]?.operationID && { operationID: group[0].operationID } }]);
        groups.delete(path);
      }
      for (const group of groups.values()) entries.push(...group);
      db.run('INSERT INTO file_turns(turn_id, directory, revision, error) VALUES (?, ?, ?, ?)', [legacy.turnID, legacy.directory ?? '', legacy.revision ?? 0, legacy.error ?? null]);
      for (const [index, entry] of entries.entries()) {
        const { operationID, ...file } = entry;
        const stored = storePatches(db, patchFilesSchema.parse([file]))[0];
        db.run('INSERT INTO file_changes(entry_id, turn_id, message_id, position, data) VALUES (?, ?, ?, ?, ?)', [String(operationID ?? `${legacy.turnID}:${index}`), legacy.turnID, legacy.turnID, index, JSON.stringify({ ...stored, entryID: operationID ?? `${legacy.turnID}:${index}` })]);
      }
    }
    db.exec('DROP TABLE turn_diffs');
    db.run("DELETE FROM conversation_schema WHERE key = 'diff_retention'");
  });
}
