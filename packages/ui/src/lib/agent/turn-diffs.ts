import { recordedTurnDiffSchema, recordedTurnDiffEntrySchema, turnDiffActionResultSchema } from '@openchamber/sdk/agent-backends';
import { runtimeFetch } from '../runtime-fetch';

export const turnDiffClient = {
  async read(sessionID: string, turnID: string, directory?: string | null) {
    const response = await runtimeFetch('/api/openchamber/turn-diffs', { query: { sessionID, turnID, ...directory && { directory } } });
    if (!response.ok) throw new Error(`Turn diff read failed: ${response.status}`);
    return recordedTurnDiffSchema.parse(await response.json());
  },
  async entry(sessionID: string, turnID: string, entryID: string, directory?: string | null) {
    const response = await runtimeFetch('/api/openchamber/turn-diffs', { query: { sessionID, turnID, entryID, ...directory && { directory } } });
    if (!response.ok) throw new Error(`Turn diff read failed: ${response.status}`);
    return recordedTurnDiffEntrySchema.parse(await response.json());
  },
  async apply(sessionID: string, turnID: string, action: 'undo' | 'reapply', directory?: string | null) {
    const response = await runtimeFetch('/api/openchamber/turn-diffs/apply', { method: 'POST',
      ...directory && { query: { directory } }, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionID, turnID, action }) });
    if (!response.ok) throw new Error(`File changes action failed: ${response.status}`);
    return turnDiffActionResultSchema.parse(await response.json());
  },
};
