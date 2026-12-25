import type { SyncEvent } from '@openchamber/sdk/conversations/events';
import { syncEventMessageID, syncEventSessionID } from '@openchamber/sdk/conversations/events';
import { applyMessagePatch, applyToolTransition } from '@openchamber/sdk/conversations/message-updates';
import type { ConversationStorage } from './conversation-storage.js';

export function recordHistoryEvent(store: ConversationStorage, event: SyncEvent) {
  const sessionID = syncEventSessionID(event);
  if (!sessionID) return;
  if (event.type === 'session.deleted') {
    store.remove(sessionID);
    return;
  }
  return store.session(sessionID, db => {
    if (event.type === 'session.revert.committed') {
      db.run(`INSERT OR IGNORE INTO context_inputs(id, data)
        SELECT id, json_extract(data, '$.info') FROM messages WHERE turn_sequence > 0
        AND json_extract(data, '$.info.role') = 'synthetic' AND json_extract(data, '$.info.metadata.transferCheckpoint') = 1
        AND (turn_sequence, ordinal) >= (SELECT turn_sequence, ordinal FROM messages WHERE id = ?)`, [event.properties.to]);
      const removed = db.all(`DELETE FROM messages WHERE session_id = ? AND (turn_sequence, ordinal) >=
        (SELECT turn_sequence, ordinal FROM messages WHERE session_id = ? AND id = ?) RETURNING id`, [sessionID, sessionID, event.properties.to]);
      store.outputs.remove(sessionID, removed.map(row => String(row.id)));
      return;
    }
    if (event.type === 'message.compaction.delta') {
      const row = db.get(`SELECT id FROM messages WHERE session_id = ? AND json_extract(data, '$.info.role') = 'compaction'
        ORDER BY turn_sequence DESC, ordinal DESC LIMIT 1`, [sessionID]);
      const info = row && store.messageInfo(sessionID, String(row.id));
      if (info?.role === 'compaction' && info.status === 'running') {
        store.appendDelta(sessionID, info.id, '', event.properties.delta);
      }
      return info?.id;
    }
    let messageID = syncEventMessageID(event);
    if (!messageID) return;
    if (event.type === 'message.patched' && event.properties.patch.shell) {
      const row = db.get("SELECT id FROM messages WHERE session_id = ? AND json_extract(data, '$.info.shellID') = ?", [sessionID, messageID.slice('shell:'.length)]);
      if (!row) return;
      messageID = String(row.id);
    }
    if (event.type === 'message.removed') {
      db.run('DELETE FROM messages WHERE session_id = ? AND id = ?', [sessionID, messageID]);
      store.outputs.remove(sessionID, [messageID]);
      return messageID;
    }
    if (event.type === 'message.part.updated') {
      store.savePart(event.properties.part);
      return messageID;
    }
    const previous = store.messageInfo(sessionID, messageID);
    if (event.type === 'message.updated') {
      let info = event.properties.info;
      if (info.role === 'compaction' && info.status !== 'running') {
        const row = db.get(`SELECT id FROM messages WHERE session_id = ? AND json_extract(data, '$.info.role') = 'compaction'
          ORDER BY turn_sequence DESC, ordinal DESC LIMIT 1`, [sessionID]);
        const running = row && store.messageInfo(sessionID, String(row.id));
        if (running?.role === 'compaction' && running.status === 'running') info = { ...info, id: running.id, time: running.time };
        db.run('DELETE FROM message_deltas WHERE message_id = ? AND part_id = ?', [info.id, '']);
      }
      store.saveInfo(info);
      if (previous && previous.time.created !== info.time.created) db.run('UPDATE messages SET turn_sequence = (SELECT COALESCE(MAX(turn_sequence), 0) + 1 FROM messages WHERE session_id = ?) WHERE id = ?', [sessionID, info.id]);
      return info.id;
    }
    if (!previous) return;
    switch (event.type) {
      case 'message.patched': {
        const info = applyMessagePatch(previous, event.properties.patch);
        store.saveInfo(info);
        if (previous.time.created !== info.time.created) db.run(`UPDATE messages SET turn_sequence =
          (SELECT COALESCE(MAX(turn_sequence), 0) + 1 FROM messages WHERE session_id = ?) WHERE session_id = ? AND id = ?`, [sessionID, sessionID, messageID]);
        break;
      }
      case 'message.parts.replaced':
        store.replaceParts(previous, event.properties.parts);
        break;
      case 'message.part.delta': {
        const part = store.part(sessionID, messageID, event.properties.partID);
        if (part?.type === 'text' || part?.type === 'reasoning' || (part?.type === 'tool' && part.state.status === 'pending' && event.properties.field === 'raw')) {
          store.appendDelta(sessionID, messageID, event.properties.partID, event.properties.delta);
        }
        break;
      }
      case 'message.tool.transition': {
        const part = store.part(sessionID, messageID, event.properties.partID);
        if (part?.type === 'tool') store.savePart(applyToolTransition(part, event.properties.transition));
        break;
      }
      default:
        return;
    }
    return previous.id;
  });
}
