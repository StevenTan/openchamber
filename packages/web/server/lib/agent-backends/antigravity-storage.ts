import { z } from 'zod';
import type { AcpConversation, AcpTurn, LegacyAcpTurn } from '@openchamber/sdk/agent-backends';
import { acpMessages, acpSession } from '@openchamber/sdk/conversations/antigravity';
import type { QuestionSessionApi } from '../agent-question/src/runtime.js';
import type { ConversationStorage } from './conversation-storage.js';

export type StoredConversation = AcpConversation & { forms: Array<Parameters<QuestionSessionApi['form']['create']>[0] & { state: { status: 'pending' | 'answered' | 'cancelled'; answer?: Record<string, string> } }> };

export function importTurn(turn: LegacyAcpTurn, nativeIndex: number): AcpTurn {
  const inputs = [{ id: turn.id, assistantID: turn.assistantID, created: turn.created, modelID: turn.modelID, variant: turn.variant, inputContext: turn.inputContext }, ...turn.followups.map(input => ({ ...input, assistantID: `${input.id}_assistant`, modelID: input.modelID ?? turn.modelID }))];
  return { id: turn.id, created: turn.created, ...turn.completed && { completed: turn.completed },
    ...turn.error && { error: { type: 'AntigravityError', message: turn.error } },
    inputs: inputs.map((input, index) => ({ id: input.id, assistantID: input.assistantID, created: input.created, modelID: input.modelID,
      ...input.variant && { variant: input.variant }, nativeIndex: nativeIndex + index, contextIDs: (input.inputContext ?? []).map(item => z.string().parse(item.id)) })),
    usage: [], ...turn.fileDiff && { fileDiff: turn.fileDiff },
  };
}

export function createAntigravityStorage(messages: ConversationStorage) {
  const projectHistory = (id: string) => messages.readSession(id, db => {
    const version = db.get('PRAGMA user_version')?.user_version;
    if (version === 2) return;
    db.transaction(() => {
      let nativeIndex = 0;
      for (const row of db.iterate('SELECT id, sequence, data FROM turns ORDER BY sequence')) {
        const legacy: LegacyAcpTurn = JSON.parse(z.string().parse(row.data));
        if (version === 0 && legacy.followups.length) {
          const sequence = z.number().parse(row.sequence);
          db.run('DELETE FROM messages WHERE turn_sequence = ?', [sequence]);
          messages.saveMessages(acpMessages({ id }, legacy), sequence);
        }
        const turn = importTurn(legacy, nativeIndex);
        nativeIndex += turn.inputs.length;
        db.run('UPDATE turns SET summary = ?, data = ? WHERE id = ?', [JSON.stringify(turn), JSON.stringify(turn), turn.id]);
      }
      db.exec('PRAGMA user_version = 2');
    });
  });
  const metadata = (session: StoredConversation) => {
    const info = messages.catalog.get(session.id);
    if (info) {
      session.title = info.title;
      session.archived = info.time.archived ?? null;
      session.metadata = info.metadata;
    }
    return session;
  };
  const saveTurn = (session: StoredConversation, turn: AcpTurn) => {
    return messages.session(session.id, db => {
      projectHistory(session.id);
      return db.transaction(() => {
      db.run(`INSERT INTO turns(session_id, id, model_id, summary, data) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(session_id, id) DO UPDATE SET summary = excluded.summary, data = excluded.data`,
      [session.id, turn.id, turn.usage.at(-1)?.modelID ?? '', JSON.stringify(turn), JSON.stringify(turn)]);
      });
    });
  };
  const save = (session: StoredConversation, turn?: AcpTurn) => {
    const { turns: _turns, tokens, ...metadata } = session;
    const stored = tokens && { ...tokens, output: tokens.output + tokens.reasoning };
    messages.index.run("INSERT INTO sessions(id, backend_id, data) VALUES (?, 'antigravity', ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data", [session.id, JSON.stringify({ ...metadata, tokens: stored, turns: [] })]);
    const info = messages.catalog.save(acpSession(session), 'antigravity', session.nativeID, session.draft);
    session.title = info.title;
    session.archived = info.time.archived ?? null;
    session.metadata = info.metadata;
    if (turn) saveTurn(session, turn);
  };
  return {
    save,
    metadata,
    sessions: (): StoredConversation[] => messages.index.all("SELECT data FROM sessions WHERE backend_id = 'antigravity' AND id NOT IN (SELECT id FROM fork_copies)").map(row => {
      const session: StoredConversation = JSON.parse(z.string().parse(row.data));
      if (session.tokens) session.tokens.output -= session.tokens.reasoning;
      return metadata(session);
    }),
    summaries: (id: string): AcpTurn[] => {
      projectHistory(id);
      return (messages.readSession(id, db => db.all(`SELECT summary FROM turns WHERE sequence IN (
      SELECT MAX(turns.sequence) FROM turns, json_each(turns.data, '$.usage') AS sample
      WHERE session_id = ? AND json_extract(sample.value, '$.modelID') IS NOT NULL
      GROUP BY json_extract(sample.value, '$.modelID')
    ) OR sequence = (SELECT MAX(sequence) FROM turns)
      OR sequence = (SELECT MAX(sequence) FROM turns WHERE json_extract(summary, '$.completed') IS NOT NULL)
      ORDER BY sequence`, [id])) ?? []).map(row => JSON.parse(z.string().parse(row.summary)));
    },
    inputCount(id: string): number {
      projectHistory(id);
      return Number(messages.readSession(id, db => db.get("SELECT COUNT(*) AS count FROM turns, json_each(turns.data, '$.inputs') AS input WHERE json_extract(input.value, '$.nativeInput') IS NOT 0")?.count) ?? 0);
    },
    turn(id: string, turnID: string): AcpTurn | undefined {
      const row = messages.readSession(id, db => db.get('SELECT data FROM turns WHERE session_id = ? AND id = ?', [id, turnID]));
      return row ? JSON.parse(z.string().parse(row.data)) : undefined;
    },
    userMessageID(id: string, number: number) {
      return messages.readSession(id, db => z.string().optional().parse(db.get(`SELECT id FROM messages
        WHERE session_id = ? AND json_extract(data, '$.info.role') = 'user'
        ORDER BY turn_sequence, ordinal LIMIT 1 OFFSET ?`, [id, number - 1])?.id));
    },
    message: messages.message,
    messages: messages.messages,
    rename: messages.rename,
    remove: messages.remove,
  };
}
