import { z } from "zod";
import type { commandTools } from "./contracts.js";
import { loadSqliteOpener, type SqliteConnection } from "../../message-search/sqlite.js";

type Snapshot = z.infer<typeof commandTools.store.input>;
export type StoredKey = z.infer<typeof commandTools.list_stores.output>["stores"][number];

const MAX_VALUE_BYTES = 1024 * 1024;
const MAX_SESSION_BYTES = 16 * 1024 * 1024;

export function createSessionMemory(index?: SqliteConnection) {
  const db = index ?? loadSqliteOpener()?.(":memory:");
  if (!db) throw new Error("SQLite is unavailable");
  db.exec(`CREATE TABLE IF NOT EXISTS session_store (
    session_id TEXT NOT NULL, key TEXT NOT NULL, description TEXT, bytes INTEGER NOT NULL,
    value TEXT NOT NULL, used INTEGER NOT NULL, PRIMARY KEY(session_id, key)
  );
  CREATE INDEX IF NOT EXISTS session_store_order ON session_store(session_id, used, bytes)`);
  const latest = "(SELECT coalesce(max(used), 0) FROM session_store WHERE session_id = ?)";
  const jsonString = z.string().transform(text => z.string().parse(JSON.parse(text)));
  return {
    store({ key, value, description }: Snapshot, sessionID: string) {
      const json = JSON.stringify(value);
      const bytes = Buffer.byteLength(json);
      if (bytes > MAX_VALUE_BYTES) throw new Error(`store value is ${bytes} UTF-8 JSON bytes. Maximum is 1 MiB (${MAX_VALUE_BYTES} bytes).`);
      db.transaction(() => {
        db.run(`INSERT OR REPLACE INTO session_store(session_id, key, description, bytes, value, used)
          VALUES (?, ?, ?, ?, ?, ${latest} + 1)`, [sessionID, JSON.stringify(key), JSON.stringify(description) ?? null, bytes, json, sessionID]);
        const usage = db.get("SELECT sum(bytes) AS total FROM session_store WHERE session_id = ?", [sessionID]);
        if (Number(usage?.total) <= MAX_SESSION_BYTES) return;
        db.run(`WITH newest AS (
          SELECT rowid AS id, sum(bytes) OVER (ORDER BY used DESC) AS retained
          FROM session_store WHERE session_id = ?
        )
        DELETE FROM session_store WHERE rowid IN (SELECT id FROM newest WHERE retained > ?)`,
        [sessionID, MAX_SESSION_BYTES]);
      });
      return { key };
    },
    load({ key }: { key: string }, sessionID: string) {
      const encoded = JSON.stringify(key);
      const row = db.get("SELECT value, description FROM session_store WHERE session_id = ? AND key = ?", [sessionID, encoded]);
      if (!row) return {};
      db.run(`UPDATE session_store SET used = ${latest} + 1 WHERE session_id = ? AND key = ? AND used < ${latest}`,
        [sessionID, sessionID, encoded, sessionID]);
      const value: Snapshot["value"] = JSON.parse(z.string().parse(row.value));
      return { value, ...row.description !== null && { storeDescription: jsonString.parse(row.description) } };
    },
    list(sessionID: string, limit = -1): StoredKey[] {
      return db.all("SELECT key, description, bytes FROM session_store WHERE session_id = ? ORDER BY used DESC LIMIT ?", [sessionID, limit])
        .map(row => ({ key: jsonString.parse(row.key), bytes: z.number().parse(row.bytes),
          ...row.description !== null && { description: jsonString.parse(row.description) } }));
    },
    delete(key: string, sessionID: string) {
      return { deleted: db.get("DELETE FROM session_store WHERE session_id = ? AND key = ? RETURNING key", [sessionID, JSON.stringify(key)]) !== null };
    },
    clear(id: string) { db.run("DELETE FROM session_store WHERE session_id = ?", [id]); },
    rename(from: string, to: string) { db.run("UPDATE session_store SET session_id = ? WHERE session_id = ?", [to, from]); },
    close() { if (!index) db.close(); },
  };
}
