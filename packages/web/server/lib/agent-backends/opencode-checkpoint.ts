import type { ConversationApi } from './conversation-contract.js';
import type { CheckpointSpan } from '@openchamber/sdk/conversations/http';
import type { ConversationStorage } from './conversation-storage.js';
import { checkpointUsage, createRecentContext, recentBlock } from './recent-context.js';
import type { StoredKey } from '../agent-command/src/session-memory.js';

export async function openCodeCheckpoint(api: Pick<ConversationApi, 'messages'>, files: ConversationStorage['outputs'],
  sessionID: string, through: string, userCount: number, stores?: readonly StoredKey[]) {
  const recent = createRecentContext(sessionID, files, userCount, stores);
  let cursor: string | undefined;
  let started = false;
  history: do {
    const page = await api.messages(sessionID, { order: 'desc', cursor, limit: 100 });
    for (const { info, parts } of page.items) {
      if (!started && info.id !== through) continue;
      started = true;
      if (info.role !== 'user' && info.role !== 'assistant' && info.role !== 'synthetic') continue;
      if (info.role === 'synthetic' && info.metadata?.transferCheckpoint) continue;
      if (info.role === 'assistant' && recent.layer === 'dialogue' && info.finish !== 'stop') continue;
      if (!recent.add({
        id: info.id, role: info.role,
        ...info.role === 'synthetic' && { text: info.text, origin: info.origin, metadata: info.metadata },
        parts: () => parts.toReversed(),
        final: part => info.role === 'assistant' && info.finish === 'stop' && !info.error
          && info.time.completed != null && part === parts.at(-1),
      })) break history;
    }
    cursor = page.cursor.next;
  } while (cursor);
  if (!started) throw new Error('OpenCode compaction boundary not found');
  const spans: CheckpointSpan[] = [];
  const body = recent.text(spans);
  const text = recentBlock(body);
  return { text, spans, counts: checkpointUsage(text, '', body, spans) };
}
