import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { AcpInputUsage, AcpTokenUsage } from '@openchamber/sdk/agent-backends';
import { parseProto } from './vendor/protobuf.js';

const metadataBytes = z.instanceof(Uint8Array);
const emptyTokens = (): AcpTokenUsage => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
const nested = (fields: Map<number, number | Uint8Array>, key: number) => parseProto(z.instanceof(Uint8Array).parse(fields.get(key) ?? new Uint8Array()));
const count = (fields: Map<number, number | Uint8Array>, key: number) => z.number().parse(fields.get(key) ?? 0);

function firstGeneration(metadata: Uint8Array) {
  return count(nested(parseProto(metadata), 20), 3);
}

function generationUsage(data: Uint8Array) {
  const chat = nested(parseProto(data), 1);
  const usage = nested(chat, 4);
  const tokens = { input: count(usage, 2), output: count(usage, 3), reasoning: count(usage, 9), cache: { write: count(usage, 4), read: count(usage, 5) } };
  const context = { used: tokens.input + tokens.cache.read + tokens.cache.write, limit: count(nested(nested(chat, 9), 10), 4) };
  const model = chat.get(19);
  const modelID = model instanceof Uint8Array ? Buffer.from(model).toString('utf8') : undefined;
  return { tokens, context, ...modelID && { modelID } };
}

export function readAntigravityContext(dbPath: string, inputIndex: number) {
  if (!existsSync(dbPath)) return undefined;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const input = db.prepare('SELECT metadata FROM steps WHERE step_type = 14 ORDER BY idx LIMIT 1 OFFSET ?').get(inputIndex);
    if (!input) return undefined;
    const start = firstGeneration(metadataBytes.parse(input.metadata));
    const row = db.prepare('SELECT data FROM gen_metadata WHERE idx >= ? ORDER BY idx DESC LIMIT 1').get(start);
    if (!row) return undefined;
    const { context } = generationUsage(metadataBytes.parse(row.data));
    return context.used > 0 && context.limit > 0 ? context : undefined;
  } finally { db.close(); }
}

export function readAntigravityUsage(dbPath: string, previous?: { inputIndex: number; tokens: AcpTokenUsage }) {
  if (!existsSync(dbPath)) return undefined;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const sessionTokens = previous ? structuredClone(previous.tokens) : emptyTokens();
    const inputOffset = previous?.inputIndex ?? 0;
    const inputs = db.prepare('SELECT metadata FROM steps WHERE step_type = 14 ORDER BY idx LIMIT -1 OFFSET ?').all(inputOffset)
      .map(row => firstGeneration(metadataBytes.parse(row.metadata)));
    const samples: AcpInputUsage[] = [];
    if (previous && inputs.length === 0) return { samples, sessionTokens };
    for (const row of db.prepare('SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx').iterate(previous ? inputs[0] ?? 0 : 0)) {
      const generation = z.number().parse(row.idx);
      const sample = generationUsage(metadataBytes.parse(row.data));
      const { tokens } = sample;
      sessionTokens.input += tokens.input;
      sessionTokens.output += tokens.output;
      sessionTokens.reasoning += tokens.reasoning;
      sessionTokens.cache.read += tokens.cache.read;
      sessionTokens.cache.write += tokens.cache.write;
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
