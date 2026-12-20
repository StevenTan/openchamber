import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { UsageUpdate } from '@agentclientprotocol/sdk';
import type { AcpInputUsage, AcpTokenUsage, AcpTurn } from '@openchamber/sdk/agent-backends';
import type { MessageRecord } from '@openchamber/sdk/conversations/http';
import type { AssistantMessage } from '@openchamber/sdk/conversations/model';
import type { StoredConversation } from './antigravity-storage.js';
import type { ConversationRuntime } from './conversation-runtime.js';
import type { ConversationStorage } from './conversation-storage.js';
import { parseProto } from './vendor/protobuf.js';

const metadataBytes = z.instanceof(Uint8Array);
const emptyTokens = (): AcpTokenUsage => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
const nested = (fields: Map<number, number | Uint8Array>, key: number) => parseProto(z.instanceof(Uint8Array).parse(fields.get(key) ?? new Uint8Array()));
const count = (fields: Map<number, number | Uint8Array>, key: number) => z.number().parse(fields.get(key) ?? 0);

const tokenCounts = z.object({
  inputTokens: z.number(), outputTokens: z.number(), thoughtTokens: z.number().nullish(),
  cachedReadTokens: z.number().nullish(), cachedWriteTokens: z.number().nullish(),
});
const usageMetadata = z.object({ turnUsage: tokenCounts.optional() }).nullish();

export function turnTokens(usage: z.infer<typeof tokenCounts>): AcpTokenUsage {
  const reasoning = usage.thoughtTokens ?? 0;
  return { input: usage.inputTokens, output: usage.outputTokens - reasoning, reasoning,
    cache: { read: usage.cachedReadTokens ?? 0, write: usage.cachedWriteTokens ?? 0 } };
}

export function liveTurnTokens(update: UsageUpdate) {
  const usage = usageMetadata.parse(update._meta?.antigravity)?.turnUsage;
  return usage && turnTokens(usage);
}

export function addTokens(total: AcpTokenUsage, tokens: AcpTokenUsage): AcpTokenUsage {
  return { input: total.input + tokens.input, output: total.output + tokens.output, reasoning: total.reasoning + tokens.reasoning,
    cache: { read: total.cache.read + tokens.cache.read, write: total.cache.write + tokens.cache.write } };
}

function firstGeneration(metadata: Uint8Array) {
  return count(nested(parseProto(metadata), 20), 3);
}

function generationUsage(data: Uint8Array) {
  const chat = nested(parseProto(data), 1);
  const usage = nested(chat, 4);
  const tokens = turnTokens({ inputTokens: count(usage, 2), outputTokens: count(usage, 3), thoughtTokens: count(usage, 9),
    cachedWriteTokens: count(usage, 4), cachedReadTokens: count(usage, 5) });
  const context = { used: tokens.input + tokens.cache.read + tokens.cache.write, limit: count(nested(nested(chat, 9), 10), 4) };
  const model = chat.get(19);
  const modelID = model instanceof Uint8Array ? Buffer.from(model).toString('utf8') : undefined;
  return { tokens, context, ...modelID && { modelID } };
}

function latestGeneration(dbPath: string) {
  if (!existsSync(dbPath)) return;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get();
    if (row) return generationUsage(metadataBytes.parse(row.data));
  } finally { db.close(); }
}

const compactionLimit = (limit: number) => Math.ceil(limit * 0.8);

export function shouldCompactAntigravity(dbPath: string): boolean {
  const sample = latestGeneration(dbPath);
  if (!sample) return false;
  const { context, tokens } = sample;
  return context.limit > 0 && context.used + tokens.output + tokens.reasoning >= compactionLimit(context.limit);
}

export function antigravityContext(dbPath: string, modelID: string, context: AcpInputUsage['context'], streaming = false) {
  if (streaming && !existsSync(`${dbPath}-wal`)) return context;
  let sample;
  try {
    sample = latestGeneration(dbPath);
  } catch (error) {
    if (z.object({ errcode: z.literal(5) }).safeParse(error).success
      || (error instanceof Error && error.message === 'no such table: gen_metadata')) return context;
    throw error;
  }
  if (!sample || !sample.context.limit || (sample.modelID && sample.modelID !== modelID)) return context;
  return { ...context, compactionLimit: compactionLimit(sample.context.limit) };
}

export function liveContext(dbPath: string, turns: AcpTurn[], { modelID, context: previous }: Pick<AssistantMessage, 'modelID' | 'context'>,
  { used, size }: Pick<UsageUpdate, 'used' | 'size'>) {
  const context = { used, limit: size };
  const current = antigravityContext(dbPath, modelID, context, true);
  if (current.compactionLimit) return current;
  if (previous?.limit === size && previous.compactionLimit) return { ...previous, used };
  for (let i = turns.length - 1; i >= 0; i--) {
    const sample = turns[i]?.usage.findLast(item => item.modelID === modelID && item.context.limit === context.limit);
    if (sample?.context.compactionLimit) return { ...context, compactionLimit: sample.context.compactionLimit };
  }
  return context;
}

export function restoreContextLimit(dbPath: string, records: MessageRecord[], streaming: boolean) {
  const latest = records.reduce<MessageRecord['info'] | undefined>((last, { info }) =>
    info.role === 'assistant' && info.context && (!last || info.time.created > last.time.created) ? info : last, undefined);
  if (latest?.role === 'assistant' && latest.context && !latest.context.compactionLimit) {
    latest.context = antigravityContext(dbPath, latest.modelID, latest.context, streaming);
  }
}

export function refreshHistoryUsage(options: { storage: ConversationStorage; runtime: ConversationRuntime },
  dbPath: string, session: StoredConversation, turn: AcpTurn) {
  const usage = readAntigravityUsage(dbPath,
    session.tokens && turn.inputs[0] ? { inputIndex: turn.inputs[0].nativeIndex, tokens: session.tokens } : undefined);
  if (!usage) return;
  session.tokens = usage.sessionTokens;
  const inputs = new Set(turn.inputs.map(input => input.nativeIndex));
  turn.usage = usage.samples.filter(sample => inputs.has(sample.inputIndex));
  for (const input of turn.inputs) {
    const samples = turn.usage.filter(sample => sample.inputIndex === input.nativeIndex);
    const latest = samples.at(-1);
    if (!latest) continue;
    const tokens = samples.map(sample => sample.tokens).reduce(addTokens);
    const info = options.storage.messageInfo(session.id, input.assistantID);
    if (info?.role !== 'assistant') continue;
    const threshold = compactionLimit(latest.context.limit);
    latest.context = { ...(info.context ?? latest.context), ...threshold > 0 && { compactionLimit: threshold } };
    options.runtime.publish([{ type: 'message.updated', properties: { info: { ...info, tokens,
      ...latest.context.limit > 0 && { context: latest.context }, ...latest.modelID && { modelID: latest.modelID },
    } } }], session.directory);
  }
}

export function readAntigravityUsage(dbPath: string, previous?: { inputIndex: number; tokens?: AcpTokenUsage }) {
  if (!existsSync(dbPath)) return undefined;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    let sessionTokens = previous?.tokens ?? emptyTokens();
    const inputOffset = previous?.inputIndex ?? 0;
    const inputs = db.prepare('SELECT metadata FROM steps WHERE step_type = 14 ORDER BY idx LIMIT -1 OFFSET ?').all(inputOffset)
      .map(row => firstGeneration(metadataBytes.parse(row.metadata)));
    const samples: AcpInputUsage[] = [];
    if (previous && inputs.length === 0) return { samples, sessionTokens };
    for (const row of db.prepare('SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx').iterate(previous ? inputs[0] ?? 0 : 0)) {
      const generation = z.number().parse(row.idx);
      const sample = generationUsage(metadataBytes.parse(row.data));
      sessionTokens = addTokens(sessionTokens, sample.tokens);
      if (sample.context.used === 0) continue;
      samples.push({ generation, inputIndex: inputOffset + inputs.findLastIndex(start => start <= generation), ...sample });
    }
    return { samples, sessionTokens };
  } finally {
    db.close();
  }
}

export function readAntigravityInputCount(dbPath: string): number {
  if (!existsSync(dbPath)) return 0;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return z.object({ count: z.number() }).parse(db.prepare('SELECT COUNT(*) AS count FROM steps WHERE step_type = 14').get()).count;
  } finally { db.close(); }
}
