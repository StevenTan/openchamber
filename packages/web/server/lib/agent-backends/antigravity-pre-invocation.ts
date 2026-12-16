import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { shouldCompactAntigravity } from './antigravity-usage.js';

const { conversationId, invocationNum } = z.object({ conversationId: z.string(), invocationNum: z.number() }).parse(JSON.parse(readFileSync(0, 'utf8')));
const database = path.join(z.string().parse(process.argv[2]), `${path.basename(conversationId)}.db`);
if (invocationNum > 0 && shouldCompactAntigravity(database)) {
  writeFileSync(`${database}.compact`, '');
  process.stdout.write('{"terminationBehavior":"terminate"}');
} else {
  process.stdout.write('{}');
}
