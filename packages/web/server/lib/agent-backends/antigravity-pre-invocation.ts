import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { shouldCompactAntigravity } from './antigravity-usage.js';

const { conversationId, hookEventName, lastUserInput, invocationNum } = z.object({
  conversationId: z.string(), hookEventName: z.string().optional(), lastUserInput: z.string().optional(), invocationNum: z.number().optional(),
}).parse(JSON.parse(readFileSync(0, 'utf8')));
const database = path.join(z.string().parse(process.argv[2]), `${path.basename(conversationId)}.db`);
const summarizing = lastUserInput?.startsWith('<openchamber_compaction>');
if (hookEventName === 'PreToolUse') {
  process.stdout.write(summarizing ? '{"decision":"deny","reason":"Only summarize existing context."}' : '{}');
} else if (!summarizing && invocationNum && shouldCompactAntigravity(database)) {
  writeFileSync(`${database}.compact`, '');
  process.stdout.write('{"terminationBehavior":"terminate"}');
} else {
  process.stdout.write('{}');
}
