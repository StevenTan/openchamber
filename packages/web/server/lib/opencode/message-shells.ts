
import { z } from 'zod';
import { readToolEnvelope } from '../openchamber-control/tool-envelope.js';
import { isRecord, isString } from '../shared/object-guards.js';
import type { MessageRecord } from '@openchamber/sdk/conversations/http';
import type { Part } from '@openchamber/sdk/conversations/model';

interface ShellToolInput {
  native?: unknown;
  state?: unknown;
  name?: unknown;
}

interface TextToolState {
  content: [{ type: 'text'; text: string }];
  metadata?: unknown;
}

export const PART_SHELLS_HEADER = 'x-openchamber-part-shells';

export const CONTENT_SHELL_METADATA_KEY = 'openchamberContentShell';

const ALWAYS_WHOLE_TOOLS = new Set(['subagent', 'task', 'edit', 'write', 'patch']);

export const parsePartShellsHeader = (value: string | string[] | undefined) => {
  if (!isString(value)) return null;
  const [version, ...tools] = value.split(',').map((token) => token.trim());
  if (version !== 'v1') return null;
  return new Set(tools.filter(Boolean));
};

const textLength = (content: unknown[]) => {
  let chars = 0;
  for (const item of content) {
    if (isRecord(item) && item.type === 'text' && isString(item.text)) chars += item.text.length;
  }
  return chars;
};

const isEnvelopeTool = <Name>(name: Name) => name === 'execute' || String(name).startsWith('openchamber');
const MAX_ENVELOPE_CHARS = 256 * 1024;
const ACTIONS_THE_CHAT_DRAWS_FROM_THEIR_RESULT = new Set(['image.generate']);

const singleTextSchema = z.tuple([z.object({ type: z.literal('text'), text: z.string().max(MAX_ENVELOPE_CHARS) })]);
const recordedCallSchema = z.object({ tool: z.string(), output: z.string() });

const envelopeSummary = (content: unknown[]) => {
  const single = singleTextSchema.safeParse(content);
  if (!single.success) return undefined;
  const { text } = single.data[0];
  const head = text.trimStart();
  if ((head[0] !== '{' && head[0] !== '"') || !head.slice(0, 48).includes('schemaVersion')) return undefined;
  const envelope = readToolEnvelope(text);
  return envelope ? { ok: envelope.ok, action: envelope.action } : undefined;
};

function shellTool(part: ShellToolInput & { state: TextToolState }, keepWhole: ReadonlySet<string>): ShellToolInput & { state: TextToolState };
function shellTool(part: ShellToolInput, keepWhole: ReadonlySet<string>): ShellToolInput;
function shellTool(part: ShellToolInput, keepWhole: ReadonlySet<string>): ShellToolInput {
  const { native: _native, ...tool } = part;
  const state = tool.state;
  if (!isRecord(state) || (state.status !== 'completed' && state.status !== 'error')) return tool;
  if (isString(tool.name) && (keepWhole.has(tool.name) || ALWAYS_WHOLE_TOOLS.has(tool.name))) return tool;
  const content = Array.isArray(state.content) ? state.content : [];
  const originalMetadata = isRecord(state.metadata) ? state.metadata : {};
  const metadata = Array.isArray(originalMetadata.openchamberToolCalls) ? {
    ...originalMetadata,
    openchamberToolCalls: originalMetadata.openchamberToolCalls.map(call => {
      const recorded = recordedCallSchema.safeParse(call);
      if (!recorded.success) return call;
      const nestedState: TextToolState = {
        ...call, content: [{ type: 'text', text: recorded.data.output }],
      };
      const nested = shellTool({ name: recorded.data.tool, state: nestedState }, keepWhole).state;
      return { ...call, output: nested.content[0].text, metadata: nested.metadata };
    }),
  } : originalMetadata;
  const { output: _output, ...keptMetadata } = metadata;
  if (content.length === 0 && _output === undefined) return tool;
  const envelope = isEnvelopeTool(tool.name) ? envelopeSummary(content) : undefined;
  if (envelope?.ok && ACTIONS_THE_CHAT_DRAWS_FROM_THEIR_RESULT.has(envelope.action)) return tool;
  const marker = envelope ? { chars: textLength(content), envelope } : { chars: textLength(content) };
  return {
    ...tool,
    state: {
      ...state,
      content: [{ type: 'text', text: '' }],
      metadata: { ...keptMetadata, [CONTENT_SHELL_METADATA_KEY]: marker },
    },
  };
}

const shellPart = <Part>(part: Part, keepWhole: ReadonlySet<string>) => {
  if (!isRecord(part)) return part;
  if (part.type === 'tool') return shellTool(part, keepWhole);
  if ((part.type === 'reasoning' || part.type === 'text') && 'native' in part) {
    const { native: _native, ...rest } = part;
    return rest;
  }
  return part;
};

const shellMessage = <Message>(message: Message, keepWhole: ReadonlySet<string>) => {
  if (!isRecord(message)) return message;
  const { native: _native, rawFinish: _rawFinish, snapshot: _snapshot, ...kept } = message;
  if (!Array.isArray(kept.content)) return kept;
  return { ...kept, content: kept.content.map((part) => shellPart(part, keepWhole)) };
};

export const shellMessagePage = <Payload>(payload: Payload, keepWhole: ReadonlySet<string>) => {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return payload;
  return { ...payload, data: payload.data.map((message) => shellMessage(message, keepWhole)) };
};

export function shellScriptPart(part: Part): Part {
  if (part.type !== 'tool') return part;
  const state = part.state;
  if ((state.status !== 'completed' && state.status !== 'error') || !isString(state.metadata?.codeModeParent)) return part;
  const chars = (state.output?.length ?? 0) + (state.status === 'error' ? state.error.length : 0);
  if (!chars && !(state.status === 'completed' && state.attachments?.length)) return part;
  const metadata = { ...state.metadata, [CONTENT_SHELL_METADATA_KEY]: { chars } };
  if (state.status === 'error') return { ...part, state: { ...state, error: '', output: '', metadata } };
  const { attachments: _attachments, ...rest } = state;
  return { ...part, state: { ...rest, output: '', metadata } };
}

export const shellMessageRecords = (records: MessageRecord[]): MessageRecord[] => records.map(record => ({
  ...record,
  parts: record.parts.map(part => {
    if (part.type !== 'tool' || (part.state.status !== 'completed' && part.state.status !== 'error')) return part;
    const state = part.state;
    if (isString(state.metadata?.codeModeParent)) return shellScriptPart(part);
    const tool = shellTool({ name: part.tool, state: { ...state, content: [{ type: 'text', text: state.output ?? '' }] } }, new Set());
    const metadata = z.record(z.string(), z.json()).optional().parse(tool.state.metadata);
    const next = { ...state, output: tool.state.content[0].text, ...metadata !== undefined && { metadata } };
    if (next.status === 'completed' && metadata?.[CONTENT_SHELL_METADATA_KEY]) delete next.attachments;
    return { ...part, state: next };
  }),
}));
