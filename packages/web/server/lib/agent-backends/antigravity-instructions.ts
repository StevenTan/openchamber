import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { SqliteConnection } from '../message-search/sqlite.js';

type Instruction = {
  key: string;
  text: string;
  skills?: Array<{ name: string; description: string; path: string }>;
};

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

export function instructionUpdateForInput(db: SqliteConnection, entries: Instruction[]) {
  const row = db.get('SELECT hashes FROM agy_instruction_state ORDER BY input_index DESC LIMIT 1');
  const previous = row ? z.record(z.string(), z.string()).parse(JSON.parse(z.string().parse(row.hashes))) : {};
  const hashes: Record<string, string> = {};
  const changes: string[] = [];
  for (const { key, text, skills } of entries) {
    const prior = previous[key];
    if (!skills) {
      hashes[key] = digest(text);
      if (hashes[key] !== prior) changes.push(`[${key}]\n${text}`);
      continue;
    }
    const rows = skills.map(skill => [skill.name, skill.description, skill.path] as const);
    const current = Object.fromEntries(rows.map(row => [row[0], digest(JSON.stringify(row))]));
    // Keep the existing string-valued journal. Legacy digests and checkpoint resets need a full catalog.
    hashes[key] = JSON.stringify(current);
    if (!prior?.startsWith('{')) {
      changes.push(`[${key}]\n${text}`);
      continue;
    }
    const old = z.record(z.string(), z.string()).parse(JSON.parse(prior));
    const updated = rows.filter(([name]) => old[name] !== current[name]);
    const removed = Object.keys(old).filter(name => !Object.hasOwn(current, name));
    if (updated.length || removed.length) {
      changes.push([
        `[${key}]\nKeep unchanged skills.`,
        ...removed.length ? ['Remove by name: ' + JSON.stringify(removed)] : [],
        ...updated.length ? ['Add or replace by name [name,description,SKILL.md path]: ' + JSON.stringify(updated)] : [],
      ].join('\n'));
    }
  }
  for (const key of Object.keys(previous)) {
    if (!Object.hasOwn(hashes, key)) changes.push(`Instructions for [${key}] no longer apply.`);
  }
  if (changes.length) return { text: `OpenChamber instruction update:\n${changes.join('\n\n')}\n\n`, hashes: JSON.stringify(hashes) };
}
