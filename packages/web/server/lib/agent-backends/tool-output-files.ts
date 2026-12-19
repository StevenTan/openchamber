import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { SqliteConnection } from '../message-search/sqlite.js';

export function createToolOutputFiles(directory: string, index: SqliteConnection) {
  const root = path.join(directory, 'tool-outputs');
  index.exec(`CREATE TABLE IF NOT EXISTS tool_outputs (
    session_id TEXT NOT NULL, message_id TEXT NOT NULL, file TEXT NOT NULL,
    PRIMARY KEY(session_id, message_id, file)
  );
  CREATE INDEX IF NOT EXISTS tool_output_file ON tool_outputs(file)`);

  const retain = (from: string, to: string, messageID: string, file: string) => {
    index.run(`INSERT OR IGNORE INTO tool_outputs SELECT ?, ?, file FROM tool_outputs WHERE session_id = ? AND file = ? LIMIT 1`,
      [to, messageID, from, file]);
  };
  return {
    retain,
    allocate(sessionID: string, messageID: string, activityID: string) {
      const folder = path.join(root, 'session-' + encodeURIComponent(sessionID));
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      const file = path.join(folder, activityID + '.txt');
      index.run('INSERT INTO tool_outputs VALUES (?, ?, ?)', [sessionID, messageID, file]);
      return file;
    },
    fork(from: string, to: string, copy: SqliteConnection) {
      const references = copy.all(`SELECT DISTINCT message_id, json_extract(data, '$.state.metadata.toolOutput.output_file') AS file
        FROM message_parts WHERE json_extract(data, '$.state.metadata.openchamberActivityID') IS NOT NULL AND file IS NOT NULL`);
      index.transaction(() => {
        for (const row of references) {
          retain(from, to, z.string().parse(row.message_id), z.string().parse(row.file));
        }
      });
    },
    rename(from: string, to: string) {
      index.run('UPDATE tool_outputs SET session_id = ? WHERE session_id = ?', [to, from]);
    },
    remove(id: string, messages?: string[]) {
      if (messages?.length === 0) return;
      const unused = index.transaction(() => {
        const rows = messages
          ? index.all('DELETE FROM tool_outputs WHERE session_id = ? AND message_id IN (SELECT value FROM json_each(?)) RETURNING file', [id, JSON.stringify(messages)])
          : index.all('DELETE FROM tool_outputs WHERE session_id = ? RETURNING file', [id]);
        return [...new Set(rows.map(row => z.string().parse(row.file)))].filter(file => !index.get('SELECT 1 FROM tool_outputs WHERE file = ?', [file]));
      }, 'immediate');
      const folders = new Set<string>();
      for (const file of unused) {
        fs.rmSync(file, { force: true });
        folders.add(path.dirname(file));
      }
      for (const folder of folders) if (fs.existsSync(folder) && !fs.readdirSync(folder).length) fs.rmdirSync(folder);
    },
  };
}
