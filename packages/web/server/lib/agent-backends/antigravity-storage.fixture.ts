import type { LegacyAcpTurn } from '@openchamber/sdk/agent-backends';
import { z } from 'zod';
import { acpMessages } from '@openchamber/sdk/conversations/antigravity';
import { createAntigravityStorage, importTurn, type StoredConversation } from './antigravity-storage.js';
import type { ConversationStorage } from './conversation-storage.js';

export function createAntigravityHistoryFixture(storage: ConversationStorage) {
  const history = createAntigravityStorage(storage);
  return { ...history, save(session: StoredConversation, turn?: LegacyAcpTurn) {
    const existing = turn && history.turn(session.id, turn.id);
    history.save(session, turn ? importTurn(turn, existing?.inputs[0]?.nativeIndex ?? history.inputCount(session.id)) : undefined);
    if (turn) storage.session(session.id, db => {
      const sequence = z.number().parse(db.get('SELECT sequence FROM turns WHERE id = ?', [turn.id])?.sequence);
      storage.saveMessages(acpMessages(session, turn), sequence);
    });
  } };
}
