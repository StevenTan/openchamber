import { OpenChamberControlError } from '../openchamber-control/error.js';
import { copyRecord } from './conversation-transfer.js';
import { inputOrigin } from '@openchamber/sdk/conversations/input-origin';
import type { SyncEvent } from '@openchamber/sdk/conversations/events';
import { syncEventSessionID } from '@openchamber/sdk/conversations/events';
import { applyToolTransition } from '@openchamber/sdk/conversations/message-updates';
import { checkpointIndex, type MessagePage, type MessageRecord } from '@openchamber/sdk/conversations/http';
import type { ConversationStorage } from './conversation-storage.js';
import { recordHistoryEvent } from './conversation-history-events.js';
import { messageTransaction, savePart } from './conversation-messages.js';
import type { SessionStatus, Part, ToolPart, AssistantMessage, CompactionMessage, TurnResult } from '@openchamber/sdk/conversations/model';
import type { AgentToolCall } from '@openchamber/sdk/agent-backends';
import { z } from 'zod';
import type { AcpSend } from '@openchamber/sdk/agent-backends';
import { projectUserParts } from '@openchamber/sdk/conversations/opencode';
import type { ConversationPrompt } from '@openchamber/sdk/conversations/http';
import { createMessageId } from '../dispatch-results/runtime.js';
import type { ConversationContext } from './conversation-delivery.js';
import { conversationContext } from './prompt-schema.js';
import { isString } from '../shared/object-guards.js';

function completedParts(message: MessageRecord, completed: number) {
  const { sessionID } = message.info;
  return message.parts.flatMap((part): SyncEvent[] => (part.type === 'text' || part.type === 'reasoning') && part.time?.end === undefined
    ? [{ type: 'message.part.updated', properties: { sessionID, part: { ...part, time: { start: part.time?.start ?? message.info.time.created, end: completed } } } }]
    : []);
}

export function createConversationRuntime(store: ConversationStorage, notify: (events: SyncEvent[], directory: string) => void = () => {}, statusChanged: (id: string, status: SessionStatus) => void = () => {}, userInput: (id: string, directory: string) => void = () => {}, observe?: (event: SyncEvent, owner?: string) => void) {
  const activity = new Map<string, SessionStatus>();
  const owners = new Map<string, { messageID?: string; turnID?: string }>();
  const record = (event: SyncEvent) => {
    const id = syncEventSessionID(event);
    if (!id) return;
    observe?.(event, owners.get(id)?.messageID);
    if (event.type === 'session.status') {
      if (event.properties.turnStart?.id) owners.set(id, { ...owners.get(id), turnID: event.properties.turnStart.id });
      if (event.properties.status.type === 'idle') activity.delete(id);
      else activity.set(id, event.properties.status);
      statusChanged(id, event.properties.status);
    }
    if (event.type === 'session.idle' || event.type === 'session.deleted') { activity.delete(id); owners.delete(id); }
    if (event.type === 'message.updated' && (event.properties.info.role === 'assistant' && !event.properties.info.time.completed
      || event.properties.info.role === 'compaction' && event.properties.info.status === 'running')) owners.set(id, { ...owners.get(id), messageID: event.properties.info.id });
    if (event.type === 'session.idle') statusChanged(id, { type: 'idle' });
    recordHistoryEvent(store, event);
  };
  const publish = (events: SyncEvent[], directory: string) => {
    for (const event of events) record(event);
    notify(events.map(event => {
      if (event.type !== 'message.part.updated' || event.properties.part.type !== 'tool') return event;
      const part = store.displayPart(event.properties.sessionID, event.properties.part.messageID, event.properties.part.id);
      return part ? { ...event, properties: { ...event.properties, part } } : event;
    }), directory);
  };
  return {
    record, publish, userInput, notify,
    assertTransferReady(id: string) {
      if (store.catalog.preparingTransfers.has(id) || store.unfinishedTransfer(id)) throw new OpenChamberControlError('Finish generating the transfer summary first', 409);
    },
    owner(sessionID: string) { return owners.get(sessionID); },
    startReply(info: AssistantMessage | CompactionMessage, turnID: string, started: number, directory: string) {
      const previousID = owners.get(info.sessionID)?.messageID;
      const previous = previousID ? store.message(info.sessionID, previousID) : undefined;
      publish([
        ...info.role === 'compaction' && previous?.info.role === 'assistant' ? completedParts(previous, info.time.created) : [],
        ...previous?.info.role === 'assistant' && !previous.info.time.completed ? [{ type: 'message.updated' as const, properties: { info: { ...previous.info, finish: 'stop' as const, time: { ...previous.info.time, completed: info.time.created } } } }] : [],
        { type: 'message.updated', properties: { info } },
        { type: 'session.status', properties: { sessionID: info.sessionID, status: { type: 'busy' }, turnStart: { id: turnID, at: started, source: 'live' } } },
      ], directory);
    },
    finish(sessionID: string, result: TurnResult, completed: number, directory: string, tokens?: AssistantMessage['tokens']) {
      const messageID = z.string().parse(owners.get(sessionID)?.messageID);
      const message = store.message(sessionID, messageID);
      if (message?.info.role !== 'assistant' && message?.info.role !== 'compaction') throw new Error('Active reply not found');
      const error = result.outcome === 'interrupted' ? { type: 'MessageAbortedError', message: 'The running turn was interrupted.' } : result.error;
      const info: AssistantMessage | CompactionMessage = message.info.role === 'compaction'
        ? { ...message.info, status: result.outcome === 'succeeded' ? 'completed' : 'failed', ...error && { error } }
        : { ...message.info, ...tokens && { tokens }, time: { ...message.info.time, completed }, finish: result.outcome === 'succeeded' ? 'stop' : 'error', ...error && { error } };
      publish([
        ...completedParts(message, completed),
        ...message.info.role === 'compaction' && message.info.status === 'completed' ? []
          : [{ type: 'message.updated' as const, properties: { info } }],
        { type: 'session.status', properties: { sessionID, status: { type: 'idle' } } },
        { type: 'session.idle', properties: { sessionID, outcome: result.outcome } },
        ...result.outcome === 'failed' && result.error ? [{ type: 'session.error' as const, properties: { sessionID, error: result.error } }] : [],
      ], directory);
    },
    project(event: SyncEvent): SyncEvent | SyncEvent[] | undefined {
      if (event.type !== 'message.part.updated' && event.type !== 'message.part.delta' && event.type !== 'message.tool.transition') return event;
      const messageID = event.type === 'message.part.updated' ? event.properties.part.messageID : event.properties.messageID;
      const partID = event.type === 'message.part.updated' ? event.properties.part.id : event.properties.partID;
      const part = store.part(event.properties.sessionID, messageID, partID);
      if (part?.type !== 'tool' || part.state.status === 'pending' || !part.state.metadata?.openchamberActivityID) return event;
      const transition = event.type === 'message.tool.transition' ? event.properties.transition : undefined;
      if (part.state.status !== 'running') {
        if ((transition?.kind !== 'failed' && transition?.kind !== 'success') || transition.end !== part.state.time.end) return;
        const parts = part.tool === 'openchamber_execute' && transition.kind === 'failed'
          ? store.message(part.sessionID, messageID, false)?.parts ?? [part] : [part];
        return parts.flatMap((item): SyncEvent[] => item.type === 'tool'
          && (item.id === part.id || item.state.status === 'error' && item.state.metadata?.codeModeParent === part.callID && item.state.time.end === transition.end)
          ? [{ type: 'message.part.updated', properties: { sessionID: part.sessionID, part: item } }] : []);
      }
      const native = event.type === 'message.tool.transition' ? applyToolTransition(part, event.properties.transition)
        : event.type === 'message.part.updated' ? event.properties.part : undefined;
      if (native?.type !== 'tool' || (native.state.status !== 'completed' && native.state.status !== 'error')) return;
      const parts = native.state.status === 'error' && part.tool === 'openchamber_execute'
        ? store.message(part.sessionID, messageID, false)?.parts ?? [part] : [part];
      return settledActivities(parts, [native]).map(updated => ({
        type: 'message.part.updated', properties: { sessionID: part.sessionID, part: updated },
      }));
    },
    stageContext(sessionID: string, input: ConversationContext) {
      store.session(sessionID, db => db.run('INSERT INTO context_inputs(id, data) VALUES (?, ?)', [input.id ?? createMessageId(Date.now()), JSON.stringify(conversationContext.parse(input))]));
    },
    pendingContext(sessionID: string): ConversationContext[] {
      return (store.readSession(sessionID, db => db.all('SELECT id, data FROM context_inputs ORDER BY rowid')) ?? []).map(row => ({ ...JSON.parse(z.string().parse(row.data)), id: z.string().parse(row.id) }));
    },
    consumedContext(sessionID: string, inputs: ConversationContext[]) {
      store.session(sessionID, db => { for (const input of inputs) db.run('DELETE FROM context_inputs WHERE id = ?', [input.id ?? null]); });
    },
    admit(sessionID: string, input: AcpSend & { agents?: ConversationPrompt['agents'] }, source: 'user' | 'synthetic', directory?: string, created = Date.now()) {
      const context: MessageRecord[] = input.context.map(item => ({ info: { id: item.id ?? createMessageId(created), sessionID, role: 'synthetic', origin: item.origin ?? 'host', text: item.text, time: { created }, ...item.description !== undefined && { description: item.description }, ...item.metadata && { metadata: item.metadata } }, parts: [] }));
      const message: MessageRecord = source === 'synthetic'
        ? { info: { id: input.id, sessionID, role: 'synthetic', origin: input.origin ?? inputOrigin(input.metadata) ?? 'host', text: input.text, time: { created }, ...input.description !== undefined && { description: input.description }, ...input.metadata && { metadata: input.metadata } }, parts: [] }
        : { info: { id: input.id, sessionID, role: 'user', origin: input.origin ?? inputOrigin(input.metadata) ?? 'user', time: { created }, ...input.metadata && { metadata: input.metadata } }, parts: projectUserParts({ text: input.text, files: input.files.map(file => ({ mime: file.mime, data: '', ...file.filename !== undefined && { name: file.filename }, source: { type: 'uri', uri: file.url } })), agents: (input.agents ?? []).map(agent => ({ name: agent.name, ...agent.mention && { mention: agent.mention } })) }, { sessionID, messageID: input.id, created }) };
      publish([...context, message].filter(item => !store.message(sessionID, item.info.id)).flatMap(({ info, parts }): SyncEvent[] => [
        { type: 'message.updated', properties: { info } },
        { type: 'message.parts.replaced', properties: { sessionID, messageID: info.id, parts } },
      ]), directory ?? store.catalog.get(sessionID)?.directory ?? '');
    },
    statuses: () => Object.fromEntries(activity),
    replaceStatuses(backendID: string, values: Record<string, SessionStatus>) {
      for (const [id, owner] of store.catalog.owners()) if (owner === backendID) activity.delete(id);
      for (const [id, status] of Object.entries(values)) if (status.type !== 'idle') activity.set(id, status);
      return values;
    },
    tool(sessionID: string, call: AgentToolCall & { messageID: string }, directory: string) {
      const recorded = store.toolPart(sessionID, call.messageID, call.callID, `${call.namespace}_${call.name}`);
      const partID = recorded?.id ?? call.partID ?? `host_tool_${call.id}`;
      const base = { sessionID, messageID: call.messageID };
      const output = call.result?.content.filter(item => item.type === 'text').map(item => item.text).join('\n') ?? '';
      const metadata = z.record(z.string(), z.json()).parse({ ...recorded?.type === 'tool' && recorded.state.status !== 'pending' && recorded.state.metadata, ...call.result?._meta, ...call.metadata, openchamberActivityID: call.id });
      const fetchCall = z.object({ id: z.string(), input: z.record(z.string(), z.json()), output: z.string().optional(), status: z.enum(['running', 'completed', 'error']), time: z.object({ start: z.number(), end: z.number().optional() }) }).optional().parse(metadata.fetchCall);
      delete metadata.fetchCall;
      if (call.namespace === 'openchamber' && call.name === 'execute') {
        for (const key of ['toolCalls', 'openchamberToolCalls']) {
          const calls = z.array(z.object({ tool: z.string() }).catchall(z.json())).optional().parse(metadata[key]);
          if (calls) metadata[key] = calls.filter(item => item.tool === 'fetch');
        }
      }
      const error = call.error ?? (call.result?.isError ? output : undefined);
      if (call.namespace === 'openchamber_commands' && call.name === 'write_stdin' && call.result?.structuredContent?.output_file) {
        store.outputs.retain(sessionID, sessionID, call.messageID, z.string().parse(call.result.structuredContent.output_file));
      }
      const input = z.record(z.string(), z.json()).parse(call.input);
      const part: ToolPart = { ...base, id: partID, callID: call.callID, type: 'tool', tool: `${call.namespace}_${call.name}`,
        state: error !== undefined ? { status: 'error', input, error, metadata, time: { start: call.started, end: call.completed ?? call.started } }
          : call.completed ? { status: 'completed', input, output, metadata, time: { start: call.started, end: call.completed }, attachments: (call.result?.content ?? []).filter(item => item.type === 'image').map((item, index) => ({ ...base, type: 'file', id: `${call.id}_${index}`, mime: z.string().parse(item.mimeType), url: `data:${item.mimeType};base64,${item.data}` })) }
            : { status: 'running', input, metadata, time: { start: call.started } } };
      const events: SyncEvent[] = [{ type: 'message.part.updated', properties: { sessionID, part } }];
      if (fetchCall) {
        const id = `host_fetch_${call.callID}_${fetchCall.id}`;
        const fetchMetadata = { openchamberActivityID: id, codeModeParent: call.callID };
        const fetchPart: ToolPart = { ...base, id, callID: id, type: 'tool', tool: 'webfetch', state: fetchCall.status === 'error'
          ? { status: 'error', input: fetchCall.input, error: fetchCall.output || 'Fetch failed', metadata: fetchMetadata, time: { start: fetchCall.time.start, end: z.number().parse(fetchCall.time.end) } }
          : fetchCall.status === 'completed' ? { status: 'completed', input: fetchCall.input, output: fetchCall.output ?? '', metadata: fetchMetadata, time: { start: fetchCall.time.start, end: z.number().parse(fetchCall.time.end) } }
            : { status: 'running', input: fetchCall.input, metadata: fetchMetadata, time: { start: fetchCall.time.start } } };
        events.push({ type: 'message.part.updated', properties: { sessionID, part: fetchPart } });
      }
      publish(events, directory);
    },
    mergeMessages(records: MessageRecord[], whole = true) {
      return records.map(message => {
        const existing = store.message(message.info.sessionID, message.info.id, whole);
        if (!existing) return message;
        const updates = settledActivities(existing.parts, message.parts);
        if (updates.length) store.session(message.info.sessionID, db => messageTransaction(db, () => {
          for (const part of updates) savePart(db, part);
        }));
        return mergeToolActivity(message, existing, updates);
      });
    },
    async fork(from: string, to: string, read: (cursor?: string) => Promise<MessagePage>, readSource: (cursor?: string) => Promise<MessagePage>) {
      async function* sourceMessages() {
        let cursor: string | undefined;
        do {
          const page = await readSource(cursor);
          yield* page.items;
          cursor = page.cursor.next;
        } while (cursor);
      }
      const source = sourceMessages();
      const identities = new Map<string, string>();
      if (store.hasImportedHistory(from)) {
        let stamp = 0;
        store.session(to, db => db.transaction(() => {
          store.session(from, parent => {
            for (const row of parent.iterate('SELECT id, ordinal FROM messages WHERE turn_sequence = 0 ORDER BY ordinal')) {
              const record = store.message(from, z.string().parse(row.id));
              if (!record) continue;
              stamp = Math.max(stamp + 1, record.info.time.created);
              identities.set(record.info.id, createMessageId(stamp));
              store.saveMessages([copyRecord(record, to, identities)], 0, z.number().parse(row.ordinal));
            }
            for (const row of parent.iterate("SELECT data FROM context_inputs WHERE json_extract(data, '$.metadata.transferCheckpoint') = 1")) {
              db.run('INSERT INTO context_inputs(id, data) VALUES (?, ?)', [createMessageId(Date.now()), z.string().parse(row.data)]);
            }
          });
        }));
      }
      let cursor: string | undefined;
      do {
        const page = await read(cursor);
        for (const message of page.items) {
          const parent = await source.next();
          const originalID = z.string().parse(parent.value?.info.id);
          identities.set(originalID, message.info.id);
          const info = store.messageInfo(from, originalID);
          if (!info) continue;
          const original = store.hydrate(from, info);
          const copied = { ...original, parts: original.parts.map(part => ({ ...part, sessionID: to, messageID: message.info.id, ...part.type === 'tool' && part.state.status === 'completed' && { state: { ...part.state, ...part.state.attachments && { attachments: part.state.attachments.map(file => ({ ...file, sessionID: to, messageID: message.info.id })) } } } })) };
          store.saveMessages([mergeToolActivity(message, copied)]);
        }
        cursor = page.cursor.next;
      } while (cursor);
      store.session(to, db => {
        store.outputs.fork(from, to, identities);
        if (!identities.size) return;
        db.transaction(() => {
          db.exec('CREATE TEMP TABLE fork_ids (source TEXT PRIMARY KEY, target TEXT NOT NULL) WITHOUT ROWID');
          for (const [source, target] of identities) db.run('INSERT INTO fork_ids VALUES (?, ?)', [source, target]);
          db.exec(`UPDATE message_parts AS part
            SET data = json_set(part.data, '$.state.metadata.openchamberTurnDiff.turnID', ids.target)
            FROM fork_ids AS ids WHERE ids.source = json_extract(part.data, '$.state.metadata.openchamberTurnDiff.turnID');
            DROP TABLE fork_ids;`);
        });
      });
      store.copyDiffs(from, to, identities);
    },
    copyMemory: store.copyMemory,
    copyingFork: store.catalog.copyingFork,
    importedUsers: store.importedUsers,
    hasImportedHistory: store.hasImportedHistory,
    isImported: store.isImported,
    transferCheckpoint(id: string, messageID: string) {
      return store.readSession(id, db => {
        const notice = store.messageInfo(id, messageID);
        if (notice?.role !== 'compaction' || !notice.metadata?.transferredFrom || notice.status !== 'completed') return null;
        const row = db.get(`SELECT json_extract(data, '$.info.text') AS text FROM messages
          WHERE (turn_sequence, ordinal) > (SELECT turn_sequence, ordinal FROM messages WHERE id = ?)
          AND (json_extract(data, '$.info.metadata.transferCheckpoint') = 1
            OR json_extract(data, '$.info.metadata.transferredFrom') IS NOT NULL)
          ORDER BY turn_sequence, ordinal LIMIT 1`, [messageID]);
        const index = checkpointIndex(notice.metadata);
        if (isString(row?.text)) return { items: [{ role: 'user', text: row.text, ...index }] };
        if (row || notice.metadata.openchamberImported) return null;
        const pending = db.get(`SELECT json_extract(data, '$.text') AS text FROM context_inputs
          WHERE json_extract(data, '$.metadata.transferCheckpoint') = 1 LIMIT 1`);
        return isString(pending?.text) ? { pending: true, items: [{ role: 'user', text: pending.text, ...index }] } : null;
      }) ?? null;
    },
    importedMessage(id: string, messageID: string) {
      return store.readSession(id, db => db.get('SELECT 1 FROM messages WHERE turn_sequence = 0 AND id = ?', [messageID]) ? store.message(id, messageID) : undefined);
    },
    importedUserID(id: string, n: number) {
      return store.readSession(id, db => z.string().optional().parse(db.get("SELECT id FROM messages WHERE turn_sequence = 0 AND json_extract(data, '$.info.role') = 'user' ORDER BY ordinal LIMIT 1 OFFSET ?", [n - 1])?.id));
    },
    messages: store.messages,
    toolFiles: store.outputs.references,
    attachment: store.outputs.attachment,
    message: store.message,
    messageTail: store.messageTail,
    remove(id: string) {
      store.remove(id);
    },
    close: store.close,
  };
}
export type ConversationRuntime = ReturnType<typeof createConversationRuntime>;


function settledActivities(parts: Part[], native: Part[]): ToolPart[] {
  const updates: ToolPart[] = [];
  for (const part of parts) {
    if (part.type !== 'tool' || part.state.status !== 'running' || !part.state.metadata?.openchamberActivityID) continue;
    const parent = part.state.metadata.codeModeParent;
    const source = native.find(item => item.type === 'tool' && item.callID === (parent ?? part.callID));
    if (source?.type !== 'tool') continue;
    const state = source.state;
    if (state.status !== 'error' && state.status !== 'completed') continue;
    const time = { start: part.state.time.start, end: state.time.end };
    if (parent) {
      if (state.status === 'error') updates.push({ ...part, state: {
        ...part.state, status: 'error', error: state.error, ...state.errorType && { errorType: state.errorType }, time,
      } });
    } else {
      updates.push({ ...part, state: {
        ...state, input: part.state.input, metadata: { ...state.metadata, ...part.state.metadata }, time,
      } });
    }
  }
  return updates;
}

function mergeToolActivity(message: MessageRecord, existing: MessageRecord, updates = settledActivities(existing.parts, message.parts)): MessageRecord {
  const matched = new Set<Part>();
  const parts = existing.parts.flatMap(part => {
    const native = message.parts.find(item => item.id === part.id || (item.type === 'tool' && part.type === 'tool' && item.callID === part.callID));
    if (native) matched.add(native);
    if (part.type === 'tool' && part.state.status !== 'pending' && part.state.metadata?.openchamberActivityID) {
      return [{ ...(updates.find(update => update.id === part.id) ?? part), id: native?.id ?? part.id }];
    }
    return native ? [native] : [];
  });
  return { ...message, parts: [...parts, ...message.parts.filter(part => !matched.has(part))] };
}
