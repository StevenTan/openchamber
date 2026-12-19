import { z } from 'zod';
import type { ToolInput } from '@openchamber/sdk/conversations/model';
import type { ApplicationSessions, SessionMessage } from '../agent-backends/sessions.js';
import { asNonEmptyString, isString } from '../shared/guards.js';
import type { ControlInput } from './contracts.js';
import { OpenChamberControlError } from './error.js';
import { positiveInteger } from './session-listing.js';

interface ToolOutput {
  tool: string;
  callId: string;
  status: 'completed' | 'error';
  input?: { cmd: string; workdir?: string };
  inputTruncated?: boolean;
  output: string;
  output_file?: string;
  truncated?: boolean;
}

export interface TextMessage {
  id: string;
  role: string;
  createdAt: number | null;
  completedAt: number | null;
  model: string | null;
  text: string;
  truncated?: boolean;
  outputs?: ToolOutput[];
}

const readOptions = z.object({
  turnLimit: z.number().int().min(1).max(10).optional(),
  maxOutputCharsPerItem: z.number().int().min(0).max(20000).optional(),
  includeOutputs: z.boolean().default(false),
  messageId: z.string().trim().min(1).optional(),
  cursor: z.string().regex(/^(?:[0-9]|10):.+$/).transform(value => {
    const split = value.indexOf(':');
    return { turns: Number(value.slice(0, split)) || undefined, id: value.slice(split + 1) };
  }).optional(),
});

export function messageOptions(input: ControlInput) {
  const parsed = readOptions.safeParse(input);
  if (!parsed.success) throw new OpenChamberControlError(parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join(', '), 400);
  const { messageId, cursor } = parsed.data;
  const role = input.lastAssistant === true ? 'assistant' : (asNonEmptyString(input.role) || 'all');
  if (!['all', 'user', 'assistant'].includes(role)) throw new OpenChamberControlError('role must be all, user, or assistant', 400);
  const last = input.last === true || input.lastAssistant === true;
  const all = input.all === true;
  const turnLimit = parsed.data.turnLimit ?? (messageId ? 3 : cursor?.turns);
  if (messageId && cursor) throw new OpenChamberControlError('messageId cannot be combined with cursor', 400);
  if (all && (last || input.limit !== undefined)) throw new OpenChamberControlError('all cannot be combined with last or limit', 400);
  if (last && input.limit !== undefined) throw new OpenChamberControlError('last cannot be combined with limit', 400);
  if ((last || all) && (turnLimit || cursor)) throw new OpenChamberControlError('last and all cannot be combined with turnLimit, messageId or cursor', 400);
  if (turnLimit && input.limit !== undefined) throw new OpenChamberControlError('Use turnLimit or limit, not both', 400);
  const limit = all || turnLimit ? undefined : last ? 1 : positiveInteger(input.limit, 10, 'limit');
  return { ...parsed.data, role, turnLimit, limit, all, last };
}

type ReadOptions = ReturnType<typeof messageOptions>;
const archivedOutput = z.object({ output_file: z.string() });

function clip(value: string, max: number | undefined) {
  if (max === undefined || value.length <= max) return value;
  let end = 0;
  for (const character of value) {
    if (max === 0) break;
    end += character.length;
    max--;
  }
  return value.slice(0, end);
}

function commandFields(tool: string, input: ToolInput, max: number) {
  if (max === 0 || (tool !== 'exec_command' && tool !== 'openchamber_commands_exec_command') || !isString(input.cmd)) return {};
  const cmd = clip(input.cmd, max);
  const workdir = isString(input.workdir) ? clip(input.workdir, max) : undefined;
  return {
    input: { cmd, ...workdir !== undefined && { workdir } },
    ...(cmd !== input.cmd || (workdir !== undefined && workdir !== input.workdir)) && { inputTruncated: true },
  };
}

function project(record: SessionMessage, options: ReadOptions): TextMessage | undefined {
  const { type: role } = record;
  if ((role !== 'user' && role !== 'assistant') || (options.role !== 'all' && options.role !== role)) return;
  const value = role === 'user'
    ? asNonEmptyString(record.text) ?? ''
    : (record.content ?? []).flatMap(item => item.type === 'text' && isString(item.text) ? [item.text] : []).join('').trim();
  const outputs = record.tools?.flatMap<ToolOutput>(({ tool, callID, state }) => {
    if (state.status !== 'completed' && state.status !== 'error') return [];
    const raw = state.status === 'error' ? [state.error, state.output].filter(Boolean).join('\n') : state.output;
    const max = options.maxOutputCharsPerItem ?? 2000;
    const output = clip(raw, max);
    const file = archivedOutput.safeParse(state.metadata?.toolOutput);
    return [{
      tool, callId: callID, status: state.status, ...commandFields(tool, state.input, max), output,
      ...file.success && { output_file: file.data.output_file },
      ...output.length < raw.length && { truncated: true },
    }];
  });
  if (!value && !outputs?.length) return;
  const text = clip(value, options.maxOutputCharsPerItem);
  const provider = asNonEmptyString(record.model?.providerID);
  const model = asNonEmptyString(record.model?.id);
  return {
    id: record.id, role, createdAt: record.time.created ?? null, completedAt: record.time.completed ?? null,
    model: provider && model ? `${provider}/${model}` : null, text,
    ...text.length < value.length && { truncated: true },
    ...outputs?.length && { outputs },
  };
}

const after = (id: string, order: 'asc' | 'desc') =>
  Buffer.from(JSON.stringify({ id, order, direction: 'next' })).toString('base64url');

export function createSessionMessages(sessions: ApplicationSessions) {
  return async (sessionID: string, options: ReadOptions) => {
    const { messageId, turnLimit, limit, includeOutputs, all, last } = options;
    async function* pages(start?: string) {
      const seen = new Set<string>();
      let cursor = start;
      do {
        const page = await sessions.messages(sessionID, {
          includeOutputs, limit: all ? 200 : turnLimit ? turnLimit * 8 : 100,
          ...cursor ? { cursor } : !all && { order: 'desc' },
        });
        if (!page.data.length) return;
        const next = page.cursor?.next;
        cursor = next && !seen.has(next) ? next : undefined;
        if (cursor) seen.add(cursor);
        yield { records: page.data, cursor };
      } while (cursor);
    }

    const newerTurns = messageId && turnLimit ? Math.floor((turnLimit - 1) / 2) : 0;
    async function newer(id: string) {
      const messages: TextMessage[] = [];
      let remaining = newerTurns;
      for await (const { records } of pages(after(id, 'asc'))) {
        for (const record of records) {
          if (record.type === 'user' && remaining-- === 0) return messages;
          const message = project(record, options);
          if (message) messages.push(message);
        }
      }
      return messages;
    }

    async function continuation(id: string) {
      const page = await sessions.messages(sessionID, { cursor: after(id, 'desc'), limit: 1 });
      return page.data.length ? `${turnLimit ?? 0}:${id}` : null;
    }

    async function older() {
      const messages: TextMessage[] = [];
      let remaining = turnLimit ? turnLimit - newerTurns : undefined;
      function collect(record: SessionMessage) {
        const message = project(record, options);
        if (message) messages.push(message);
        if (remaining && record.type === 'user') remaining--;
        return remaining === 0 || messages.length === limit;
      }
      if (messageId && collect(await sessions.message(sessionID, messageId, includeOutputs))) {
        return { messages, next: await continuation(messageId) };
      }
      const before = messageId ?? options.cursor?.id;
      for await (const { records, cursor } of pages(before ? after(before, 'desc') : undefined)) {
        for (const record of records) {
          if (!collect(record)) continue;
          if (last) return { messages, next: null };
          if (record !== records.at(-1)) return { messages, next: `${turnLimit ?? 0}:${record.id}` };
          return { messages, next: cursor ? await continuation(record.id) : null };
        }
      }
      return { messages, next: null };
    }

    const [page, following] = await Promise.all([older(), messageId ? newer(messageId) : []]);
    if (all) return { messages: page.messages.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)) };
    return { messages: page.messages.reverse().concat(following), ...!last && { next: page.next } };
  };
}
