import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpCallContext } from '../agent-tool/mcp-context.js';
import { Patch } from './vendor/patch.js';

function excerptAt(source: readonly string[], index: number) {
  const start = Math.max(0, index - 2);
  return source.slice(start, start + 5).map((value, i) =>
    `${start + i + 1}: ${value.length > 160 ? value.slice(0, 160) + '…' : value}`);
}

function pairs(line: string) {
  const text = line.trim().slice(0, 160);
  const result = new Set<string>();
  for (let i = 1; i < text.length; i++) result.add(text.slice(i - 1, i + 1));
  return result;
}

export function nearbyLines({ lines, start, expected, eof }: NonNullable<Patch.MatchError['mismatch']>) {
  if (!lines.length) return;
  if (eof) return excerptAt(lines, lines.length - 1);
  const sample = expected.slice(0, 3).map(line => ({ text: line.trim(), keys: pairs(line) }));
  let best = start;
  let score = 0;
  for (let i = start; i < lines.length; i++) {
    let similarity = 0;
    for (const [offset, target] of sample.entries()) {
      const actual = lines[i + offset];
      if (actual === undefined || !target.text) continue;
      if (actual.trim() === target.text) similarity++;
      else if (target.keys.size) {
        const keys = pairs(actual);
        let shared = 0;
        for (const key of keys) if (target.keys.has(key)) shared++;
        similarity += 2 * shared / (keys.size + target.keys.size);
      }
    }
    if (similarity > score) {
      best = i;
      score = similarity;
    }
  }
  if (score < 0.4 && !start && lines.length > 5) return;
  const mismatch = expected.findIndex((line, offset) => line.trim() !== lines[best + offset]?.trim());
  return excerptAt(lines, Math.min(lines.length - 1, best + Math.max(0, mismatch)));
}

export function patchFailure(context: McpCallContext, text: string, error: Error, draft?: string, offset = 0, actual?: string[]): CallToolResult {
  if (!context.patchDrafts) throw error;
  const patch_file = draft ?? context.patchDrafts.create(context.sessionID, text);
  const source = text.replace(/\r?\n$/, '').split(/\r?\n/);
  const line = error instanceof Patch.MatchError ? error.lineNumber + offset : undefined;
  const file = error instanceof Patch.MatchError ? error.mismatch?.path : undefined;
  const failure = { patch_file, retryable: true, error: error.message.slice(0, 512), file, line,
    excerpt: excerptAt(source, (line ?? 1) - 1), actual_excerpt: actual };
  return { isError: true, structuredContent: failure, content: [{ type: 'text', text: JSON.stringify(failure) }] };
}
