import type { z } from "zod";
import type { commandTools } from "./contracts.js";

type Snapshot = z.infer<typeof commandTools.store.input>;
export type StoredKey = z.infer<typeof commandTools.list_stores.output>["stores"][number];

export function createSessionMemory() {
  const sessions = new Map<string, Map<string, { value: Snapshot["value"]; info: StoredKey }>>();
  return {
    store({ key, value, description }: Snapshot, sessionID: string) {
      let values = sessions.get(sessionID);
      if (!values) {
        values = new Map();
        sessions.set(sessionID, values);
      }
      const info = { key, bytes: Buffer.byteLength(JSON.stringify(value)), ...description !== undefined && { description } };
      const snapshot = { value: structuredClone(value), info };
      values.delete(key);
      values.set(key, snapshot);
      return { key };
    },
    load({ key }: { key: string }, sessionID: string) {
      const values = sessions.get(sessionID);
      const entry = values?.get(key);
      if (!values || !entry) return {};
      values.delete(key);
      values.set(key, entry);
      return { value: structuredClone(entry.value) };
    },
    list(sessionID: string) {
      const values = sessions.get(sessionID);
      return values ? Array.from(values.values(), entry => entry.info).reverse() : [];
    },
    delete(key: string, sessionID: string) {
      return { deleted: sessions.get(sessionID)?.delete(key) ?? false };
    },
    clear(sessionID: string) { sessions.delete(sessionID); },
    clearAll() { sessions.clear(); },
  };
}
