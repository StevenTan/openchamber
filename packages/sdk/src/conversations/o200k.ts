import { countTokens, setMergeCacheSize } from 'gpt-tokenizer/encoding/o200k_base';
import type { CheckpointSpan, CheckpointTokens } from './http.js';

setMergeCacheSize(0);

const ordinary = { disallowedSpecial: new Set<string>() };
export const countText = (text: string) => countTokens(text, ordinary);

export function measureCheckpoint(text: string, summary: string, entries: Iterable<{ section: CheckpointSpan[0]; text: string }>): CheckpointTokens {
  const tokens = { summary: countText(summary), user: 0, assistant: 0, tool: 0, total: countText(text) };
  for (const entry of entries) {
    if (entry.section !== 'other') tokens[entry.section] += countText(entry.text);
  }
  return tokens;
}
