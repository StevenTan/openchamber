import type { AcpConversationEvent } from '@openchamber/sdk/agent-backends';
import { acpSession } from '@openchamber/sdk/conversations/antigravity';
import type { SyncEvent } from '@openchamber/sdk/conversations/events';
import type { FilePart, ToolPart } from '@openchamber/sdk/conversations/model';
import { z } from 'zod';
import { isString } from '../shared/object-guards.js';
import type { SessionNotification } from '@agentclientprotocol/sdk';

export function antigravityChunk(message: { info: { id: string; sessionID: string }; partCount: number; lastPart?: { id: string; type: string } | undefined }, update: SessionNotification['update']): SyncEvent[] {
  if ((update.sessionUpdate !== 'agent_message_chunk' && update.sessionUpdate !== 'agent_thought_chunk') || update.content.type !== 'text') return [];
  const type = update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning';
  const { sessionID, id: messageID } = message.info;
  const last = message.lastPart;
  if (last?.type === type) return [{ type: 'message.part.delta', properties: { sessionID, messageID, partID: last.id, field: 'text', delta: update.content.text } }];
  return [{ type: 'message.part.updated', properties: { sessionID, part: { id: `${messageID}_${message.partCount}`, sessionID, messageID, type, text: update.content.text, time: { start: Date.now() } } } }];
}

export function nativeToolEvents() {
  const calls = new Map<string, { part: ToolPart; output: string; attachments: FilePart[] }>();
  return (sessionID: string, messageID: string, update: SessionNotification['update']): SyncEvent[] => {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return [];
    const callID = update.toolCallId;
    const previous = calls.get(callID);
    const prior = previous?.part;
    const tool = prior?.tool ?? update.name ?? update.title;
    if (tool !== 'search_web' && tool !== 'generate_image' && tool !== 'manage_task') return [];
    const owner = prior?.messageID ?? messageID;
    const base = { sessionID, messageID: owner, id: `${owner}_native_${callID}` };
    const args = z.record(z.string(), z.json()).safeParse(update.rawInput);
    const input = args.success ? args.data : prior?.state.input ?? {};
    const start = prior && prior.state.status !== 'pending' ? prior.state.time.start : Date.now();
    const time = { start, end: Date.now() };
    const attachments: FilePart[] = update.content == null ? previous?.attachments ?? [] : [];
    const text = (update.content ?? []).flatMap((item, index) => {
      if (item.type !== 'content') return [JSON.stringify(item)];
      const content = item.content;
      if (content.type === 'text') return [content.text];
      if (content.type !== 'image') return [JSON.stringify(content)];
      attachments.push({ ...base, type: 'file', id: `${base.id}_${index}`, mime: content.mimeType, url: `data:${content.mimeType};base64,${content.data}` });
      return [];
    });
    const output = update.rawOutput != null
      ? isString(update.rawOutput) ? update.rawOutput : JSON.stringify(update.rawOutput)
      : text.length ? text.join('\n') : previous?.output ?? '';
    const part: ToolPart = { ...base, type: 'tool', callID, tool, state: update.status === 'completed'
      ? { status: 'completed', input, output, time, attachments }
      : update.status === 'failed' ? { status: 'error', input, error: output, time }
        : { status: 'running', input, time: { start } } };
    if (part.state.status === 'running') calls.set(callID, { part, output, attachments });
    else calls.delete(callID);
    return [{ type: 'message.part.updated', properties: { sessionID, part } }];
  };
}

export function antigravityEvents(event: Exclude<AcpConversationEvent, { type: 'control' | 'deleted' }>): SyncEvent[] {
  const { session } = event;
  if (event.type === 'forked') return [
    { type: 'session.created', properties: { info: acpSession(session) } },
    { type: 'session.forked', properties: { sessionID: session.id, parentID: event.parentID } },
  ];
  if (event.type === 'reverted') return [
    { type: 'session.revert.committed', properties: { sessionID: session.id, to: event.messageID } },
    { type: 'session.patched', properties: { sessionID: session.id, patch: { revert: null } } },
  ];
  if (event.type === 'session') {
    const info = acpSession(session);
    return [event.created ? { type: 'session.created', properties: { info } } : {
      type: 'session.patched', properties: { sessionID: info.id, patch: { title: info.title, ...info.outcome && { outcome: info.outcome }, ...info.model && { model: info.model }, time: { ...info.time, archived: session.archived ?? null }, tokens: info.tokens, ...info.metadata && { metadata: info.metadata }, revert: session.revert ?? null } },
    }];
  }
  return [];
}
