import { z } from 'zod';
import type { MessageRecord } from '@openchamber/sdk/conversations/http';
import type { Part } from '@openchamber/sdk/conversations/model';
import type { SqliteConnection } from '../message-search/sqlite.js';
import { readMessagePatches, storeMessagePatches } from './conversation-patches.js';

export function messageTransaction<T>(db: SqliteConnection, work: () => T): T {
  db.exec('SAVEPOINT conversation_message');
  try { const value = work(); db.exec('RELEASE conversation_message'); return value; }
  catch (error) { db.exec('ROLLBACK TO conversation_message; RELEASE conversation_message'); throw error; }
}

export function initializeMessages(db: SqliteConnection) {
  db.exec(`CREATE TABLE IF NOT EXISTS message_parts (message_id TEXT NOT NULL, id TEXT NOT NULL, ordinal INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(message_id, id));
    CREATE INDEX IF NOT EXISTS message_part_order ON message_parts(message_id, ordinal);
    CREATE INDEX IF NOT EXISTS message_part_call ON message_parts(message_id, json_extract(data, '$.callID'));
    CREATE TABLE IF NOT EXISTS message_deltas (sequence INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL, part_id TEXT NOT NULL, delta TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS message_delta_order ON message_deltas(message_id, part_id, sequence);
    CREATE TRIGGER IF NOT EXISTS delete_message_parts AFTER DELETE ON messages BEGIN
      DELETE FROM message_parts WHERE message_id = OLD.id;
      DELETE FROM message_deltas WHERE message_id = OLD.id;
    END;
    CREATE TABLE IF NOT EXISTS conversation_schema (key TEXT PRIMARY KEY, value INTEGER NOT NULL);`);
  if (db.get("SELECT value FROM conversation_schema WHERE key = 'message_parts'")) return;
  migrateMessageParts(db);
  db.run("INSERT INTO conversation_schema(key, value) VALUES ('message_parts', 1)");
}

export function migrateMessageParts(db: SqliteConnection) {
  messageTransaction(db, () => {
    db.run(`INSERT OR REPLACE INTO message_parts(message_id, id, ordinal, data)
      SELECT messages.id, json_extract(part.value, '$.id'), CAST(part.key AS INTEGER), part.value
      FROM messages, json_each(messages.data, '$.parts') AS part`);
    db.run("UPDATE messages SET data = json_set(data, '$.parts', json('[]')) WHERE json_array_length(data, '$.parts') > 0");
  });
}

export function readMessageInfo(db: SqliteConnection, id: string): MessageRecord['info'] | undefined {
  const row = db.get('SELECT data FROM messages WHERE id = ?', [id]);
  return row ? JSON.parse(z.string().parse(row.data)).info : undefined;
}

export function readPart(db: SqliteConnection, messageID: string, id: string): Part | undefined {
  const row = db.get('SELECT data FROM message_parts WHERE message_id = ? AND id = ?', [messageID, id]);
  return row ? JSON.parse(z.string().parse(row.data)) : undefined;
}

export function saveMessageInfo(db: SqliteConnection, info: MessageRecord['info'], sequence?: number, ordinal = 0) {
  db.run(`INSERT INTO messages(session_id, id, turn_sequence, ordinal, data)
    VALUES (?, ?, COALESCE(?, (SELECT turn_sequence FROM messages WHERE id = ?), (SELECT COALESCE(MAX(turn_sequence), 0) + 1 FROM messages)), ?, ?)
    ON CONFLICT(session_id, id) DO UPDATE SET turn_sequence = excluded.turn_sequence, ordinal = excluded.ordinal, data = excluded.data`,
  [info.sessionID, info.id, sequence ?? null, info.id, ordinal, JSON.stringify({ info, parts: [] })]);
}

export function savePart(db: SqliteConnection, info: MessageRecord['info'], part: Part, ordinal?: number) {
  const stored = storeMessagePatches(db, { info, parts: [part] }).parts[0];
  messageTransaction(db, () => {
    db.run(`INSERT INTO message_parts(message_id, id, ordinal, data)
      VALUES (?, ?, COALESCE(?, (SELECT ordinal FROM message_parts WHERE message_id = ? AND id = ?), (SELECT COALESCE(MAX(ordinal), -1) + 1 FROM message_parts WHERE message_id = ?)), ?)
      ON CONFLICT(message_id, id) DO UPDATE SET data = excluded.data, ordinal = excluded.ordinal`,
    [info.id, part.id, ordinal ?? null, info.id, part.id, info.id, JSON.stringify(stored)]);
    db.run('DELETE FROM message_deltas WHERE message_id = ? AND part_id = ?', [info.id, part.id]);
  });
}

export function replaceMessageParts(db: SqliteConnection, info: MessageRecord['info'], parts: Part[]) {
  messageTransaction(db, () => {
    db.run('DELETE FROM message_parts WHERE message_id = ?', [info.id]);
    db.run('DELETE FROM message_deltas WHERE message_id = ?', [info.id]);
    for (const [ordinal, part] of parts.entries()) savePart(db, info, part, ordinal);
  });
}

export function readMessage(db: SqliteConnection, info: MessageRecord['info'], whole: boolean): MessageRecord {
  const id = info.id;
  const chunks = new Map<string, string[]>();
  for (const row of db.iterate('SELECT part_id, delta FROM message_deltas WHERE message_id = ? ORDER BY sequence', [id])) {
    const key = z.string().parse(row.part_id);
    const values = chunks.get(key) ?? [];
    values.push(z.string().parse(row.delta));
    chunks.set(key, values);
  }
  if (info.role === 'compaction') info.summary += (chunks.get('') ?? []).join('');
  const parts: Part[] = db.all('SELECT data FROM message_parts WHERE message_id = ? ORDER BY ordinal', [id]).map(row => JSON.parse(z.string().parse(row.data)));
  for (const part of parts) {
    const text = (chunks.get(part.id) ?? []).join('');
    if (part.type === 'text' || part.type === 'reasoning') part.text += text;
    else if (part.type === 'tool' && part.state.status === 'pending') part.state.raw += text;
  }
  return readMessagePatches(db, { info, parts }, whole);
}
