import { z } from 'zod';
import type { AcpConversation, LegacyAcpTurn, AgentToolCall } from '../agent-backends.js';
import type { Session, Message, Part, ToolPart } from './model.js';
import type { ProviderCatalog } from './http.js';
import { partIds } from './identities.js';

const emptyUsage = () => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
export function acpSession(session: AcpConversation): Session {
  const model = session.config.find(option => option.category === 'model' && option.type === 'select');
  const thought = session.config.find(option => option.category === 'thought_level' && option.type === 'select');
  const outcome = session.turns.at(-1)?.outcome;
  const idle = session.turns.reduce<number | undefined>((idle, turn) => turn.completed ?? idle, undefined);
  return { id: session.id, ...outcome && { outcome }, backendID: 'antigravity', projectID: session.directory, directory: session.directory,
    title: session.title, agent: 'antigravity', cost: 0, tokens: session.tokens ?? emptyUsage(), metadata: session.metadata ? z.record(z.string(), z.json()).parse(session.metadata) : undefined,
    ...model?.type === 'select' && { model: { id: model.currentValue, providerID: 'antigravity', ...thought?.type === 'select' && { variant: thought.currentValue } } },
    time: { created: session.created, updated: session.updated, ...session.archived != null && { archived: session.archived }, ...idle !== undefined && { idle }, ...session.viewed !== undefined && { viewed: session.viewed } },
    ...session.revert && { revert: session.revert },
    ...session.fork && { fork: session.fork } };
}

export function acpCatalog(session: AcpConversation): ProviderCatalog {
  const model = session.config.find(option => option.category === 'model' && option.type === 'select');
  const thought = session.config.find(option => option.category === 'thought_level' && option.type === 'select');
  const variants = thought?.type === 'select' ? thought.options.flatMap(option => 'group' in option ? option.options : [option]).map(option => ({ id: option.value })) : [];
  const models = model?.type === 'select' ? model.options.flatMap(option => 'group' in option ? option.options : [option]) : [];
  const limits = new Map(session.turns.flatMap(turn => turn.usage.flatMap(sample => sample.modelID && sample.context.limit > 0 ? [[sample.modelID, sample.context.limit] as const] : [])));
  return {
    providers: [{ id: 'antigravity', name: 'Antigravity', activation: 'enabled', package: 'antigravity' }],
    models: models.map(option => ({ id: option.value, modelID: option.value, providerID: 'antigravity', name: option.name,
      capabilities: { tools: true, input: ['text', 'image'], output: ['text'] }, variants,
      time: { released: 0 }, cost: [], status: 'active', enabled: true, limit: { ...limits.has(option.value) && { context: limits.get(option.value) } } })),
    ...model?.type === 'select' && { default: { id: model.currentValue, providerID: 'antigravity', ...thought?.type === 'select' && { variant: thought.currentValue } } },
  };
}

export function acpMessages(session: Pick<AcpConversation, 'id'>, turn: LegacyAcpTurn): Array<{ info: Message; parts: Part[] }> {
  const inputs = [{ id: turn.id, text: turn.text, files: turn.files, created: turn.created, inputContext: turn.inputContext, updateIndex: 0, toolCallCount: 0, modelID: turn.modelID, variant: turn.variant }, ...turn.followups];
  const replies = inputs.map((input, index) => {
    const selection = input.modelID === undefined ? turn : input;
    const completed = inputs[index + 1]?.created ?? turn.completed;
    const last = index === inputs.length - 1;
    const parts: Part[] = [];
    return { info: { id: index === 0 ? turn.assistantID : `${input.id}_assistant`, sessionID: session.id, role: 'assistant', agent: 'antigravity', providerID: 'antigravity', modelID: selection.modelID ?? turn.modelID, ...selection.variant && { variant: selection.variant },
      time: { created: input.created, ...completed && { completed } }, ...completed && { finish: last && turn.error ? 'error' as const : 'stop' as const },
      ...last && turn.error && { error: { type: 'AntigravityError', message: turn.error } }, ...last && turn.tokens && { tokens: turn.tokens }, context: last ? turn.context : undefined } satisfies Extract<Message, { role: 'assistant' }>, parts };
  });
  const replyAt = (updateIndex: number, toolCallCount: number) => replies[inputs.reduce((position, input, index) => input.updateIndex <= updateIndex && input.toolCallCount <= toolCallCount ? index : position, 0)]!;
  const tools = new Map<string, ToolPart>();
  const recorded = (call: AgentToolCall, messageID: string): ToolPart => {
    const base = { sessionID: session.id, messageID };
    const output = call.result?.content.filter(item => item.type === 'text').map(item => item.text).join('\n') ?? '';
    const metadata = z.record(z.string(), z.json()).parse({ ...call.result?._meta, ...call.metadata });
    const error = call.error ?? (call.result?.isError ? output : undefined);
    return { ...base, id: `${messageID}_${call.id}`, callID: call.callID, type: 'tool', tool: `${call.namespace}_${call.name}`,
      state: error !== undefined ? { status: 'error', input: z.record(z.string(), z.json()).parse(call.input), error, metadata, time: { start: call.started, end: call.completed! } }
        : call.completed ? { status: 'completed', input: z.record(z.string(), z.json()).parse(call.input), output, metadata, time: { start: call.started, end: call.completed }, attachments: call.result?.content.filter(item => item.type === 'image').map((item, index) => ({ ...base, type: 'file' as const, id: `${call.id}_${index}`, mime: item.mimeType!, url: `data:${item.mimeType};base64,${item.data}` })) }
          : { status: 'running', input: z.record(z.string(), z.json()).parse(call.input), metadata, time: { start: call.started } } };
  };
  let toolCallCount = 0;
  for (let index = 0; index <= turn.updates.length; index++) {
    for (const call of (turn.toolCalls ?? []).filter(call => call.updateIndex === index)) {
      const reply = replyAt(index, toolCallCount++);
      reply.parts.push(recorded(call, reply.info.id));
    }
    const update = turn.updates[index];
    if (!update) break;
    const reply = replyAt(index, toolCallCount);
    const parts = reply.parts;
    const base = { sessionID: session.id, messageID: reply.info.id };
    if ((update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') && update.content.type === 'text') {
      const type = update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning';
      const last = parts.at(-1);
      if (last?.type === type) last.text += update.content.text;
      else parts.push({ ...base, id: `${reply.info.id}_${parts.length}`, type, text: update.content.text, time: { start: reply.info.time.created, ...reply.info.time.completed && { end: reply.info.time.completed } } });
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      if (turn.toolCalls) continue;
      let tool = tools.get(update.toolCallId);
      if (!tool) {
        tool = { ...base, id: `${reply.info.id}_${update.toolCallId}`, callID: update.toolCallId, type: 'tool', tool: update.title ?? 'tool', state: { status: 'running', input: {}, time: { start: reply.info.time.created } } };
        tools.set(update.toolCallId, tool);
        parts.push(tool);
      }
      if (update.name) tool.tool = update.name.replace(/^mcp_/, '');
      const input = update.rawInput === undefined ? tool.state.input : z.record(z.string(), z.json()).parse(update.rawInput);
      const output = update.content?.map(content => content.type === 'content' && content.content.type === 'text' ? content.content.text : JSON.stringify(content)).join('\n') ?? (update.rawOutput === undefined ? tool.state.status === 'completed' ? tool.state.output : tool.state.status === 'error' ? tool.state.error : '' : JSON.stringify(update.rawOutput));
      const status = update.status ?? tool.state.status;
      if (status === 'completed') tool.state = { status: 'completed', input, output, time: { start: turn.created, end: turn.completed ?? turn.created } };
      else if (status === 'failed' || status === 'error') tool.state = { status: 'error', input, error: output, time: { start: turn.created, end: turn.completed ?? turn.created } };
      else tool.state = { status: 'running', input, time: { start: turn.created } };
    }
  }
  const changed = replies.flatMap(reply => reply.parts).filter(part => part.type === 'tool' && ['file_write', 'file_edit', 'file_patch', 'openchamber_execute'].includes(part.tool)).at(-1);
  if (turn.fileDiff && changed?.type === 'tool' && changed.state.status !== 'pending') changed.state.metadata = { ...changed.state.metadata, openchamberTurnDiff: turn.fileDiff };
  return inputs.flatMap((input, index) => [
      ...(input.inputContext ?? []).map(item => ({
        info: { id: z.string().parse(item.id), sessionID: session.id, role: 'synthetic' as const, time: { created: input.created }, text: item.text, ...item.description && { description: item.description }, ...item.metadata && { metadata: item.metadata } },
        parts: [],
      })),
      {
        info: { id: input.id, sessionID: session.id, role: 'user' as const, time: { created: input.created } }, parts: [
          { id: partIds.userText(input.id), sessionID: session.id, messageID: input.id, type: 'text' as const, text: input.text },
          ...input.files.map((file, index) => ({ ...file, id: partIds.userFile(input.id, index), sessionID: session.id, messageID: input.id, type: 'file' as const })),
        ],
      },
      replies[index]!,
    ]);
}
