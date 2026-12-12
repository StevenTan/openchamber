import { z } from 'zod';
import type { MessageRecord } from '@openchamber/sdk/conversations/http';
import type { Session } from '@openchamber/sdk/conversations/model';
import type { createAntigravityBackend } from './antigravity.js';
import type { ConversationStorage } from './conversation-storage.js';
import { readMessage } from './conversation-messages.js';

export function createAntigravitySearchSource(storage: ConversationStorage, backend: Pick<ReturnType<typeof createAntigravityBackend>, 'ready' | 'lookup'>) {
  return {
    ready: backend.ready,
    owns: (id: string) => Boolean(backend.lookup(id)),
    get: storage.catalog.get,
    *sessions() {
      let cursor: string | undefined;
      do {
        const page = storage.catalog.list({ global: true, backendID: 'antigravity', parentID: null, cursor });
        yield* page.sessions;
        cursor = page.cursor.next;
      } while (cursor);
    },
    page(session: Session, after: string | null, limit: number) {
      const { id, revert } = session;
      return storage.readSession(id, db => {
        const position = (messageID: string) => db.get('SELECT turn_sequence, ordinal FROM messages WHERE session_id = ? AND id = ?', [id, messageID]);
        const start = after && position(after);
        if (after && !start) return null;
        const end = revert && position(revert.messageID);
        const rows = db.all(`SELECT data FROM messages WHERE session_id = ?
          ${start ? 'AND (turn_sequence, ordinal) > (?, ?)' : ''}
          ${end ? 'AND (turn_sequence, ordinal) < (?, ?)' : ''}
          ORDER BY turn_sequence, ordinal LIMIT ?`,
        [id, ...start ? [Number(start.turn_sequence), Number(start.ordinal)] : [], ...end ? [Number(end.turn_sequence), Number(end.ordinal)] : [], limit]);
        return rows.map(row => {
          const { info }: MessageRecord = JSON.parse(z.string().parse(row.data));
          return info.role === 'user' || info.role === 'assistant' ? readMessage(db, info, false, true) : { info, parts: [] };
        });
      });
    },
  };
}
