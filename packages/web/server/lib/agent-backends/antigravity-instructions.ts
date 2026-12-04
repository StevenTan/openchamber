import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { SqliteConnection } from '../message-search/sqlite.js';

export function instructionUpdateForInput(db: SqliteConnection, entries: Array<{ key: string; text: string }>) {
  const row = db.get('SELECT hashes FROM agy_instruction_state ORDER BY input_index DESC LIMIT 1');
  const previous = row ? z.record(z.string(), z.string()).parse(JSON.parse(z.string().parse(row.hashes))) : {};
  const hashes = Object.fromEntries(entries.map(({ key, text }) => [key, createHash('sha256').update(text).digest('hex')]));
  const changes = entries.filter(({ key }) => previous[key] !== hashes[key]).map(({ key, text }) => `[${key}]\n${text}`);
  for (const key of Object.keys(previous)) {
    if (!Object.hasOwn(hashes, key)) changes.push(`Instructions for [${key}] no longer apply.`);
  }
  if (changes.length) return { text: `OpenChamber instruction update:\n${changes.join('\n\n')}\n\n`, hashes: JSON.stringify(hashes) };
}
