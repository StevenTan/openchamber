import { z } from 'zod';
import type { SqliteConnection } from '../message-search/sqlite.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { parseProto } from './vendor/protobuf.js';
import type { AcpTurn } from '@openchamber/sdk/agent-backends';
import type { ConversationStorage } from './conversation-storage.js';
import { setTimeout as wait } from 'node:timers/promises';

export function truncateNativeHistory(db: SqliteConnection, inputIndex: number) {
  const step = db.get('SELECT idx, metadata FROM native_history.steps WHERE step_type = 14 ORDER BY idx LIMIT 1 OFFSET ?', [inputIndex]);
  if (!step) throw new OpenChamberControlError('Native history boundary not found', 409);
  const metadata = parseProto(z.instanceof(Uint8Array).parse(step.metadata));
  const position = parseProto(z.instanceof(Uint8Array).parse(metadata.get(20)));
  const generation = z.number().parse(position.get(3) ?? 0);
  db.run('DELETE FROM native_history.steps WHERE idx >= ?', [z.number().parse(step.idx)]);
  db.run('DELETE FROM native_history.gen_metadata WHERE idx >= ?', [generation]);
  db.run('DELETE FROM native_history.executor_metadata WHERE idx >= ?', [generation]);
}

export function rewindAntigravityHistory(db: SqliteConnection, nativePath: string, messageID: string, forkNoticeID?: string) {
  const checkpoint = db.get("SELECT id FROM messages WHERE id = ? AND json_extract(data, '$.info.role') = 'compaction'", [messageID]);
  const match = db.get(`SELECT turns.sequence, turns.data, input.key AS position FROM turns, json_each(turns.data, '$.inputs') AS input
    WHERE json_extract(input.value, '$.id') = ? OR json_extract(input.value, '$.assistantID') = ?
      OR EXISTS (SELECT 1 FROM json_each(input.value, '$.contextIDs') WHERE value = ?)`, [messageID, checkpoint?.id ?? null, messageID]);
  if (!match) throw new OpenChamberControlError('History input not found', 404);
  const row = z.object({ sequence: z.number(), data: z.string(), position: z.number() }).parse(match);
  const turn: AcpTurn = JSON.parse(row.data);
  const inputPosition = row.position;
  const input = turn.inputs[inputPosition];
  if (!input) throw new OpenChamberControlError('History input not found', 404);
  const forkNotice = input.contextIDs.find(id => id === forkNoticeID);
  const cutoff = input.contextIDs.find(id => id !== forkNotice) ?? input.id;
  const boundary = z.object({ turn_sequence: z.number(), ordinal: z.number() }).parse(db.get('SELECT turn_sequence, ordinal FROM messages WHERE id = ?', [cutoff]));
  const inputIndex = input.nativeIndex;
  db.run('ATTACH DATABASE ? AS native_history', [nativePath]);
  try {
    const removed = db.transaction(() => {
      const hostOnlyTail = input.nativeInput === false
        && db.get('SELECT COUNT(*) AS count FROM native_history.steps WHERE step_type = 14')?.count === inputIndex;
      if (!hostOnlyTail) truncateNativeHistory(db, inputIndex);
      db.run('DELETE FROM agy_instruction_state WHERE input_index >= ?', [inputIndex]);
      db.run(`INSERT OR IGNORE INTO context_inputs(id, data)
        SELECT id, json_extract(data, '$.info') FROM messages
        WHERE turn_sequence = ? AND ordinal >= ? AND json_extract(data, '$.info.role') = 'synthetic'
          AND json_extract(data, '$.info.metadata.transferCheckpoint') = 1`, [boundary.turn_sequence, boundary.ordinal]);
      const deleted = db.all('DELETE FROM messages WHERE (turn_sequence, ordinal) >= (?, ?) RETURNING id', [boundary.turn_sequence, boundary.ordinal]);
      if (inputPosition === 0) db.run('DELETE FROM turns WHERE sequence >= ?', [row.sequence]);
      else {
        turn.inputs = turn.inputs.slice(0, inputPosition);
        turn.usage = turn.usage.filter(sample => sample.inputIndex < input.nativeIndex);
        turn.completed = input.created;
        delete turn.error;
        delete turn.outcome;
        turn.stopReason = 'rewound';
        db.run('DELETE FROM turns WHERE sequence > ?', [row.sequence]);
        db.run('UPDATE turns SET data = ?, summary = ? WHERE sequence = ?', [JSON.stringify(turn), JSON.stringify(turn), row.sequence]);
      }
      return deleted.map(row => String(row.id));
    }, 'immediate');
    return { messageID: cutoff, forkNotice, removed };
  } finally {
    db.exec('DETACH DATABASE native_history');
  }
}

export async function withNativeHistoryLock<T>(work: () => T): Promise<T> {
  const deadline = performance.now() + 2000;
  for (;;) {
    try {
      return work();
    } catch (error) {
      if (!z.object({ errcode: z.literal(5) }).safeParse(error).success || performance.now() >= deadline) throw error;
      await wait(25);
    }
  }
}

export async function commitAntigravityHistory(storage: ConversationStorage, sessionID: string, nativePath: string, messageID: string, forkNoticeID: string) {
  const result = await withNativeHistoryLock(() => storage.session(sessionID, db => rewindAntigravityHistory(db, nativePath, messageID, forkNoticeID)));
  const { removed, ...reverted } = result;
  storage.outputs.remove(sessionID, removed);
  return reverted;
}
