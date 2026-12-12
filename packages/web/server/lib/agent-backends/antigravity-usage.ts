import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { AcpInputUsage, AcpTokenUsage } from '@openchamber/sdk/agent-backends';
import { parseProto } from './vendor/protobuf.js';

const metadataRow = z.object({ data: z.instanceof(Uint8Array) });
const emptyTokens = (): AcpTokenUsage => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
const nested = (fields: Map<number, number | Uint8Array>, key: number) => parseProto(z.instanceof(Uint8Array).parse(fields.get(key) ?? new Uint8Array()));
const count = (fields: Map<number, number | Uint8Array>, key: number) => z.number().parse(fields.get(key) ?? 0);

export function readAntigravityUsage(dbPath: string, previous?: { inputIndex: number; tokens: AcpTokenUsage }) {
  if (!existsSync(dbPath)) return undefined;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const sessionTokens = previous ? structuredClone(previous.tokens) : emptyTokens();
    const inputOffset = previous?.inputIndex ?? 0;
    const inputs = db.prepare('SELECT metadata FROM steps WHERE step_type = 14 ORDER BY idx LIMIT -1 OFFSET ?').all(inputOffset).map(row => {
      const metadata = parseProto(z.instanceof(Uint8Array).parse(row.metadata));
      return count(nested(metadata, 20), 3);
    });
    const samples: AcpInputUsage[] = [];
    if (previous && inputs.length === 0) return { samples, sessionTokens };
    for (const row of db.prepare('SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx').iterate(previous ? inputs[0] ?? 0 : 0)) {
      const generation = z.number().parse(row.idx);
      const chat = nested(parseProto(metadataRow.parse(row).data), 1);
      const usage = nested(chat, 4);
      const tokens = { input: count(usage, 2), output: count(usage, 3), reasoning: count(usage, 9), cache: { write: count(usage, 4), read: count(usage, 5) } };
      sessionTokens.input += tokens.input;
      sessionTokens.output += tokens.output;
      sessionTokens.reasoning += tokens.reasoning;
      sessionTokens.cache.read += tokens.cache.read;
      sessionTokens.cache.write += tokens.cache.write;
      if (tokens.input + tokens.cache.read + tokens.cache.write === 0) continue;
      const model = chat.get(19);
      const modelID = model instanceof Uint8Array ? Buffer.from(model).toString('utf8') : undefined;
      samples.push({ generation, inputIndex: inputOffset + inputs.findLastIndex(start => start <= generation),
        ...modelID && { modelID }, tokens,
        context: { used: tokens.input + tokens.cache.read + tokens.cache.write, limit: count(nested(nested(chat, 9), 10), 4) },
      });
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
