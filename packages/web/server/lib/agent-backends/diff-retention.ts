import { inflateSync } from 'node:zlib';
import { z } from 'zod';
import type { SqliteConnection } from '../message-search/sqlite.js';
import { MAX_PATCH_BYTES, omitPatch, patchFilesSchema } from './conversation-patches.js';

type Files = z.infer<typeof patchFilesSchema>;

function writeFiles(db: SqliteConnection, retained: Set<string>, migration: boolean) {
  const sizes = new Map<string, number>();
  const limit = (files: Files, expired: boolean) => files.map(file => {
    if (expired) return file.patchOmitted ? file : omitPatch(file, 'expired');
    if (file.patch) return Buffer.byteLength(file.patch) > MAX_PATCH_BYTES ? omitPatch(file, 'size') : file;
    if (!migration || !file.patchRef) return file;
    let bytes = sizes.get(file.patchRef);
    if (bytes === undefined) {
      const row = db.get('SELECT data FROM patch_contents WHERE id = ?', [file.patchRef]);
      try { bytes = inflateSync(z.instanceof(Uint8Array).parse(row?.data), { maxOutputLength: MAX_PATCH_BYTES + 1 }).byteLength; }
      catch (error) {
        if (error instanceof RangeError && 'code' in error && error.code === 'ERR_BUFFER_TOO_LARGE') bytes = MAX_PATCH_BYTES + 1;
        else throw error;
      }
      sizes.set(file.patchRef, bytes);
    }
    return bytes + Buffer.byteLength(file.patchHeader ?? '') > MAX_PATCH_BYTES ? omitPatch(file, 'size') : file;
  });
  for (const row of db.all("SELECT sequence, turn_id, data FROM file_changes WHERE json_extract(data, '$.patchRef') IS NOT NULL OR json_extract(data, '$.patch') IS NOT NULL")) {
    const id = z.string().parse(row.turn_id);
    if (!migration && retained.has(id)) continue;
    const files = limit(patchFilesSchema.parse([JSON.parse(z.string().parse(row.data))]), !retained.has(id));
    db.run('UPDATE file_changes SET data = ? WHERE sequence = ?', [JSON.stringify(files[0]), z.number().parse(row.sequence)]);
  }
  for (const row of db.all(`SELECT message_id, id, data FROM message_parts
    WHERE json_extract(data, '$.state.metadata.openchamberActivityID') IS NOT NULL AND EXISTS (
      SELECT 1 FROM json_each(message_parts.data, '$.state.metadata.files') WHERE json_extract(value, '$.patchRef') IS NOT NULL OR json_extract(value, '$.patch') IS NOT NULL
    )`)) {
    const part = JSON.parse(z.string().parse(row.data));
    const turnID = part.state.metadata.openchamberTurnDiff?.turnID;
    if (!migration && retained.has(turnID)) continue;
    part.state.metadata.files = limit(patchFilesSchema.parse(part.state.metadata.files), !retained.has(turnID));
    delete part.state.metadata.openchamberContentShell;
    db.run('UPDATE message_parts SET data = ? WHERE message_id = ? AND id = ?', [JSON.stringify(part), z.string().parse(row.message_id), z.string().parse(row.id)]);
  }
}

export function retainDiffBodies(db: SqliteConnection, migration = false) {
  const rows = db.all('SELECT turn_id FROM file_turns ORDER BY sequence DESC LIMIT 50');
  const retained = new Set(rows.map(row => z.string().parse(row.turn_id)));
  writeFiles(db, retained, migration);
  db.run(`DELETE FROM patch_contents WHERE id NOT IN (
    SELECT json_extract(file.value, '$.patchRef') FROM message_parts, json_each(message_parts.data, '$.state.metadata.files') AS file WHERE json_extract(file.value, '$.patchRef') IS NOT NULL
    UNION SELECT json_extract(data, '$.patchRef') FROM file_changes WHERE json_extract(data, '$.patchRef') IS NOT NULL
  )`);
}

export function initializeDiffRetention(db: SqliteConnection) {
  if (db.get("SELECT value FROM conversation_schema WHERE key = 'diff_retention'")) return;
  db.transaction(() => {
    retainDiffBodies(db, true);
    db.run("INSERT INTO conversation_schema(key, value) VALUES ('diff_retention', 1)");
  });
}
