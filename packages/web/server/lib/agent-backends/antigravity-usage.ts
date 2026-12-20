import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { UsageUpdate } from '@agentclientprotocol/sdk';
import type { AcpInputUsage, AcpTokenUsage } from '@openchamber/sdk/agent-backends';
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

export function shouldCompactAntigravity(dbPath: string): boolean {
  if (!existsSync(dbPath)) return false;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get();
    if (!row) return false;
    const { context, tokens } = generationUsage(metadataBytes.parse(row.data));
    return context.limit > 0 && context.used + tokens.output + tokens.reasoning >= context.limit * 0.8;
  } finally { db.close(); }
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
