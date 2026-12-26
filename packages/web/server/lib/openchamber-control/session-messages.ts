import { z } from 'zod';
import type { ToolPart } from '@openchamber/sdk/conversations/model';
import type { ApplicationSessions, SessionMessage, SessionReader } from '../agent-backends/sessions.js';
import { asNonEmptyString } from '../shared/guards.js';
import { isString } from '../shared/object-guards.js';
import { attachmentReference, childIssues, clip, toolHistory, type ChildIssue } from '../agent-backends/tool-history.js';
import type { ControlInput } from './contracts.js';
import { OpenChamberControlError } from './error.js';
import { positiveInteger } from './session-listing.js';

export interface TextMessage {
  id: string;
  role: string;
  createdAt: number | null;
  completedAt: number | null;
  model: string | null;
  text: string;
  truncated?: boolean;
  attachments?: ReturnType<typeof attachmentReference>[];
  context?: { type: 'reference' | 'answer'; text: string; truncated?: boolean }[];
  parts?: (string | ReturnType<typeof toolHistory>)[];
}

const readOptions = z.object({
  messageNumber: z.number().int().positive().optional(),
  turnLimit: z.number().int().min(1).max(10).optional(),
  maxOutputCharsPerItem: z.number().int().min(0).max(20000).optional(),
  finalOnly: z.boolean().default(true),
  includeNestedTools: z.boolean().default(false),
  messageId: z.string().trim().min(1).optional(),
  cursor: z.string().regex(/^(?:[0-9]|10):.+$/).transform(value => {
    const split = value.indexOf(':');
    return { turns: Number(value.slice(0, split)) || undefined, id: value.slice(split + 1) };
  }).optional(),
});

export function messageOptions(input: ControlInput) {
  const parsed = readOptions.safeParse(input);
  if (!parsed.success) throw new OpenChamberControlError(parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join(', '), 400);
  const { messageId, messageNumber, cursor } = parsed.data;
  const role = input.lastAssistant === true ? 'assistant' : (asNonEmptyString(input.role) || 'all');
  if (!['all', 'user', 'assistant'].includes(role)) throw new OpenChamberControlError('role must be all, user, or assistant', 400);
  const last = input.last === true || input.lastAssistant === true;
  const all = input.all === true;
  if ((messageId && messageNumber) || (cursor && (messageId || messageNumber))) {
    throw new OpenChamberControlError('Choose only one of messageId, messageNumber or cursor', 400);
  }
  const byTurn = messageId || messageNumber || (!last && !all && input.limit === undefined && !cursor);
  const turnLimit = parsed.data.turnLimit ?? cursor?.turns ?? (byTurn ? 1 : undefined);
  if (all && (last || input.limit !== undefined)) throw new OpenChamberControlError('all cannot be combined with last or limit', 400);
  if (last && input.limit !== undefined) throw new OpenChamberControlError('last cannot be combined with limit', 400);
  if ((last || all) && (turnLimit || cursor)) throw new OpenChamberControlError('last and all cannot be combined with turnLimit, messageId, messageNumber or cursor', 400);
  if (turnLimit && input.limit !== undefined) throw new OpenChamberControlError('Use turnLimit or limit, not both', 400);
  const limit = all || turnLimit ? undefined : last ? 1 : positiveInteger(input.limit, 10, 'limit');
  return { ...parsed.data, role, turnLimit, limit, all, last };
}

type ReadOptions = ReturnType<typeof messageOptions>;
const archivedOutput = z.object({ output_file: z.string() });

function toolRecord(part: ToolPart, reader: SessionReader, max?: number, issues?: ChildIssue[]) {
  const stored = reader.toolFiles?.(part);
  const file = part.state.status !== 'pending' && archivedOutput.safeParse(part.state.metadata?.toolOutput);
  const refs = file && file.success ? {
    inputFile: stored?.inputFile, outputFile: file.data.output_file, images: stored?.images ?? [], recordedOnly: false,
  } : stored;
  return toolHistory(part, refs, undefined, max, issues);
}

function project(record: SessionMessage, options: ReadOptions, reader: SessionReader, isFinal: (message: SessionMessage) => boolean): TextMessage | undefined {
  const { type: role } = record;
  if ((role !== 'user' && role !== 'assistant') || (options.role !== 'all' && options.role !== role)) return;
  if (role === 'assistant' && options.finalOnly && !isFinal(record)) return;
  const max = options.maxOutputCharsPerItem;
  const parts: NonNullable<TextMessage['parts']> = [];
  let truncated = false;
  const content = record.content ?? [];
  const mixed = !options.finalOnly && content.some(item => item.type === 'tool');
  if (mixed) {
    const tools = content.filter(item => item.type === 'tool');
    const issues = childIssues(tools);
    const parents = new Set(tools.map(item => item.callID));
    for (const item of content) {
      if (item.type === 'tool') {
        const parent = item.state.status !== 'pending' && item.state.metadata?.codeModeParent;
        if (!options.includeNestedTools && isString(parent) && parents.has(parent)) continue;
        parts.push(toolRecord(item, reader, max, issues.get(item.callID)));
      } else {
        const text = clip(item.text, max);
        if (text) parts.push(text);
        if (text !== item.text) truncated = true;
      }
    }
  }
  const value = role === 'user' ? asNonEmptyString(record.text) ?? ''
    : mixed ? '' : content.map(item => item.type === 'text' ? item.text : '').join('').trim();
  const attachments = record.files?.map(file => attachmentReference(file, reader.attachment));
  if (!value && !parts.length && !attachments?.length && !(options.turnLimit && role === 'user')) return;
  const text = clip(value, max);
  const provider = asNonEmptyString(record.model?.providerID);
  const model = asNonEmptyString(record.model?.id);
  return {
    id: record.id, role, createdAt: record.time?.created ?? null, completedAt: record.time?.completed ?? null,
    model: provider && model ? `${provider}/${model}` : null, text,
    ...(truncated || text.length < value.length) && { truncated: true },
    ...parts.length && { parts },
    ...attachments?.length && { attachments },
  };
}

const after = (id: string, order: 'asc' | 'desc') =>
  Buffer.from(JSON.stringify({ id, order, direction: 'next' })).toString('base64url');

export function createSessionMessages(sessions: ApplicationSessions) {
  return async (sessionID: string, options: ReadOptions) => {
    const { messageNumber, turnLimit, limit, finalOnly, all, last } = options;
    const reader = await sessions.forSession(sessionID);
    const detailed = !finalOnly && options.role !== 'user';
    let finals: Set<string> | undefined;
    function isFinal(message: SessionMessage) {
      if (message.error || message.time?.completed == null) return false;
      if (reader.finalReplyIDs) return (finals ??= reader.finalReplyIDs(sessionID)).has(message.id);
      return message.finish === 'stop';
    }
    const messageId = messageNumber ? await reader.userMessageID(sessionID, messageNumber) : options.messageId;
    if (messageNumber && !messageId) throw new OpenChamberControlError(`User message ${messageNumber} not found`, 404);
    async function* pages(start?: string) {
      const seen = new Set<string>();
      let cursor = start;
      do {
        const page = await reader.messages(sessionID, {
          detailed, limit: all ? 200 : turnLimit ? turnLimit * 8 : 100,
          ...cursor ? { cursor } : { order: 'desc' },
        });
        if (!page.data.length) return;
        const next = page.cursor?.next;
        cursor = next && !seen.has(next) ? next : undefined;
        if (cursor) seen.add(cursor);
        yield page.data;
      } while (cursor);
    }

    function attach(message: TextMessage, item: NonNullable<SessionMessage['context']>) {
      const text = clip(item.text, options.maxOutputCharsPerItem);
      const value = { type: item.type, text, ...text !== item.text && { truncated: true } };
      const context = message.context ??= [];
      if (item.type === 'reference') context.unshift(value);
      else context.push(value);
    }

    const followingAnswers: NonNullable<SessionMessage['context']>[] = [];
    async function restOfTurn(id: string) {
      const messages: TextMessage[] = [];
      for await (const records of pages(after(id, 'asc'))) {
        for (const record of records) {
          if (record.type === 'user') return messages;
          if (record.context?.type === 'answer') followingAnswers.push(record.context);
          const message = project(record, options, reader, isFinal);
          if (message) messages.push(message);
        }
      }
      return messages;
    }

    async function* history() {
      if (messageId) yield [await reader.message(sessionID, messageId, detailed)];
      const before = messageId ?? options.cursor?.id;
      yield* pages(before ? after(before, 'desc') : undefined);
    }

    async function older() {
      const turns: TextMessage[][] = [];
      let messages: TextMessage[] = [];
      let boundary: string | undefined;
      let prompt: TextMessage | undefined;
      const answers: NonNullable<SessionMessage['context']>[] = [];
      for await (const records of history()) {
        for (const record of records) {
          if (record.context?.type === 'reference') {
            if (prompt) attach(prompt, record.context);
            continue;
          }
          if (record.type === 'synthetic' && boundary) continue;
          if (record.type !== 'synthetic') prompt = undefined;
          if (boundary) {
            if (messageNumber && turnLimit) return { turns, messages, next: messageNumber > turnLimit ? boundary : null };
            if (!turnLimit || record.type === 'user') return { turns, messages, next: boundary };
            continue;
          }
          if (record.context?.type === 'answer') answers.push(record.context);
          const message = project(record, options, reader, isFinal);
          if (record.type === 'user') {
            prompt = message;
            if (prompt) for (const answer of answers.reverse()) attach(prompt, answer);
            answers.length = 0;
          }
          if (message) messages.push(message);
          if (turnLimit && record.type === 'user') {
            turns.push(messages.reverse());
            messages = [];
            if (turns.length === turnLimit) boundary = `${turnLimit}:${record.id}`;
          } else if (messages.length === limit) {
            if (last && !prompt) return { turns, messages, next: null };
            boundary = `0:${record.id}`;
          }
        }
      }
      return { turns, messages, next: null };
    }

    const [page, following] = await Promise.all([older(), messageId ? restOfTurn(messageId) : []]);
    if (all) return { messages: page.messages.reverse().sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)) };
    const remainder = page.messages.reverse();
    if (!turnLimit) return { messages: remainder, ...!last && { next: page.next } };
    const first = page.turns[0] ?? remainder;
    const user = first.find(message => message.role === 'user');
    if (user) for (const answer of followingAnswers) attach(user, answer);
    first.push(...following);
    return { messages: page.turns.flat().concat(remainder), next: page.next };
  };
}
