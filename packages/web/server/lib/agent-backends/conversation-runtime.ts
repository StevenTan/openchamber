import { inputOrigin } from '@openchamber/sdk/conversations/input-origin';
import type { SyncEvent } from '@openchamber/sdk/conversations/events';
import { syncEventSessionID } from '@openchamber/sdk/conversations/events';
import type { MessagePage } from '@openchamber/sdk/conversations/http';
import type { MessageRecord } from '@openchamber/sdk/conversations/http';
import type { ConversationStorage } from './conversation-storage.js';
import { recordHistoryEvent } from './conversation-history-events.js';
import type { SessionStatus, Part, ToolPart, AssistantMessage, TurnResult } from '@openchamber/sdk/conversations/model';
import type { AgentToolCall } from '@openchamber/sdk/agent-backends';
import { z } from 'zod';
import type { AcpSend } from '@openchamber/sdk/agent-backends';
import { projectUserParts } from '@openchamber/sdk/conversations/opencode';
import type { ConversationPrompt } from '@openchamber/sdk/conversations/http';
import { createMessageId } from '../dispatch-results/runtime.js';
import type { ConversationContext } from './conversation-delivery.js';
import { conversationContext } from './prompt-schema.js';

export function createConversationRuntime(store: ConversationStorage, notify: (events: SyncEvent[], directory: string) => void = () => {}, statusChanged: (id: string, status: SessionStatus) => void = () => {}, userInput: (id: string, directory: string) => void = () => {}) {
  const activity = new Map<string, SessionStatus>();
  const owners = new Map<string, { messageID?: string; turnID?: string }>();
  const record = (event: SyncEvent) => {
    const id = syncEventSessionID(event);
    if (!id) return;
    if (event.type === 'session.status') {
      if (event.properties.turnStart?.id) owners.set(id, { ...owners.get(id), turnID: event.properties.turnStart.id });
      if (event.properties.status.type === 'idle') activity.delete(id);
      else activity.set(id, event.properties.status);
      statusChanged(id, event.properties.status);
    }
    if (event.type === 'session.idle' || event.type === 'session.deleted') { activity.delete(id); owners.delete(id); }
    if (event.type === 'message.updated' && event.properties.info.role === 'assistant' && !event.properties.info.time.completed) owners.set(id, { ...owners.get(id), messageID: event.properties.info.id });
    if (event.type === 'session.idle') statusChanged(id, { type: 'idle' });
    recordHistoryEvent(store, event);
  };
  const publish = (events: SyncEvent[], directory: string) => {
    for (const event of events) record(event);
    notify(events, directory);
  };
  return {
    record, publish, userInput,
    owner(sessionID: string) { return owners.get(sessionID); },
    startReply(info: AssistantMessage, turnID: string, started: number, directory: string) {
      const previousID = owners.get(info.sessionID)?.messageID;
      const previous = previousID ? store.message(info.sessionID, previousID) : undefined;
      publish([
        ...previous?.info.role === 'assistant' && !previous.info.time.completed ? [{ type: 'message.updated' as const, properties: { info: { ...previous.info, finish: 'stop' as const, time: { ...previous.info.time, completed: info.time.created } } } }] : [],
        { type: 'message.updated', properties: { info } },
        { type: 'session.status', properties: { sessionID: info.sessionID, status: { type: 'busy' }, turnStart: { id: turnID, at: started, source: 'live' } } },
      ], directory);
    },
    finish(sessionID: string, result: TurnResult, completed: number, directory: string) {
      const messageID = z.string().parse(owners.get(sessionID)?.messageID);
      const message = store.message(sessionID, messageID);
      if (message?.info.role !== 'assistant') throw new Error('Active reply not found');
      const error = result.outcome === 'interrupted' ? { type: 'MessageAbortedError', message: 'The running turn was interrupted.' } : result.error;
      publish([
        { type: 'message.updated', properties: { info: { ...message.info, time: { ...message.info.time, completed }, finish: result.outcome === 'succeeded' ? 'stop' : 'error', ...error && { error } } } },
        { type: 'session.status', properties: { sessionID, status: { type: 'idle' } } },
        { type: 'session.idle', properties: { sessionID, outcome: result.outcome } },
        ...result.outcome === 'failed' && result.error ? [{ type: 'session.error' as const, properties: { sessionID, error: result.error } }] : [],
      ], directory);
    },
    project(event: SyncEvent) {
      if (event.type !== 'message.part.updated' && event.type !== 'message.part.delta' && event.type !== 'message.tool.transition') return event;
      const messageID = event.type === 'message.part.updated' ? event.properties.part.messageID : event.properties.messageID;
      const partID = event.type === 'message.part.updated' ? event.properties.part.id : event.properties.partID;
      const part = store.message(event.properties.sessionID, messageID)?.parts.find(item => item.id === partID);
      return part?.type === 'tool' && part.state.status !== 'pending' && part.state.metadata?.openchamberActivityID ? undefined : event;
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
      const partID = call.partID ?? `host_tool_${call.id}`;
      const message = store.message(sessionID, call.messageID);
      if (!message) throw new Error('Tool activity has no assistant message');
      const base = { sessionID, messageID: message.info.id };
      const output = call.result?.content.filter(item => item.type === 'text').map(item => item.text).join('\n') ?? '';
      const recorded = message.parts.find(item => item.id === partID);
      const metadata = z.record(z.string(), z.json()).parse({ ...recorded?.type === 'tool' && recorded.state.status !== 'pending' && recorded.state.metadata, ...call.result?._meta, ...call.metadata, openchamberActivityID: call.id });
      if (call.namespace === 'openchamber' && call.name === 'execute') {
        for (const key of ['toolCalls', 'openchamberToolCalls']) {
          const calls = z.array(z.object({ tool: z.string() }).catchall(z.json())).optional().parse(metadata[key]);
          if (calls) metadata[key] = calls.filter(item => item.tool === 'fetch');
        }
      }
      const error = call.error ?? (call.result?.isError ? output : undefined);
      const input = z.record(z.string(), z.json()).parse(call.input);
      const part: ToolPart = { ...base, id: partID, callID: call.callID, type: 'tool', tool: `${call.namespace}_${call.name}`,
        state: error !== undefined ? { status: 'error', input, error, metadata, time: { start: call.started, end: call.completed ?? call.started } }
          : call.completed ? { status: 'completed', input, output, metadata, time: { start: call.started, end: call.completed }, attachments: (call.result?.content ?? []).filter(item => item.type === 'image').map((item, index) => ({ ...base, type: 'file', id: `${call.id}_${index}`, mime: z.string().parse(item.mimeType), url: `data:${item.mimeType};base64,${item.data}` })) }
            : { status: 'running', input, metadata, time: { start: call.started } } };
      const native = message.parts.find(item => item.type === 'tool' && item.callID === call.callID && item.tool === part.tool && item.id !== part.id);
      const parts: Part[] = [...message.parts.filter(item => item.id !== part.id && item.id !== native?.id), part];
      const position = message.parts.findIndex(item => item.id === part.id || item.id === native?.id);
      if (position !== -1) { parts.pop(); parts.splice(position, 0, part); }
      publish([{ type: 'message.parts.replaced', properties: { sessionID, messageID: message.info.id, parts } }], directory);
    },
    mergeMessages(records: MessageRecord[]) {
      return records.map(message => {
        const existing = store.message(message.info.sessionID, message.info.id);
        return existing ? mergeToolActivity(message, existing) : message;
      });
    },
    async fork(from: string, to: string, read: (cursor?: string) => Promise<MessagePage>) {
      let cursor: string | undefined;
      do {
        const page = await read(cursor);
        for (const message of page.items) {
          const callIDs = message.parts.flatMap(part => part.type === 'tool' ? [part.callID] : []);
          const source = store.readSession(from, db => db.get(`SELECT messages.data FROM messages,
            json_each(messages.data, '$.parts') AS part WHERE json_extract(part.value, '$.type') = 'tool'
            AND json_extract(part.value, '$.callID') IN (SELECT value FROM json_each(?)) LIMIT 1`, [JSON.stringify(callIDs)]));
          if (!source) continue;
          const original: MessageRecord = JSON.parse(z.string().parse(source.data));
          const copied = { ...original, parts: original.parts.map(part => ({ ...part, sessionID: to, messageID: message.info.id, ...part.type === 'tool' && part.state.status === 'completed' && { state: { ...part.state, ...part.state.attachments && { attachments: part.state.attachments.map(file => ({ ...file, sessionID: to, messageID: message.info.id })) } } } })) };
          const record = mergeToolActivity(message, copied);
          store.saveMessages([record]);
          for (const part of record.parts) {
            if (part.type !== 'tool' || part.state.status === 'pending') continue;
            const ref = z.object({ turnID: z.string().optional() }).optional().parse(part.state.metadata?.openchamberTurnDiff);
            if (!ref?.turnID) continue;
            const diff = store.diff(from, ref.turnID);
            if (diff) store.saveDiff({ ...diff, sessionID: to });
          }
        }
        cursor = page.cursor.next;
      } while (cursor);
    },
    messages: store.messages,
    message: store.message,
    remove(id: string) {
      store.remove(id);
    },
    close: store.close,
  };
}
export type ConversationRuntime = ReturnType<typeof createConversationRuntime>;


function mergeToolActivity(message: MessageRecord, existing: MessageRecord): MessageRecord {
  const matched = new Set<Part>();
  const parts = existing.parts.flatMap(part => {
    const native = message.parts.find(item => item.id === part.id || (item.type === 'tool' && part.type === 'tool' && item.callID === part.callID));
    if (native) matched.add(native);
    if (part.type === 'tool' && part.state.status !== 'pending' && part.state.metadata?.openchamberActivityID) {
      return [{ ...part, id: native?.id ?? part.id }];
    }
    return native ? [native] : [];
  });
  return { ...message, parts: [...parts, ...message.parts.filter(part => !matched.has(part))] };
}
