import { describe, expect, it } from 'vitest';
import { modelOutput, truncateOutput } from './src/output.ts';

describe('command output token budget', () => {
  it('budgets the serialized preview including dense code and the archive path', () => {
    const code = 'rows[123] = "中文";\n'.repeat(38);
    const fields = { truncated: false, output_file: null };
    const plain = modelOutput(fields, 'x'.repeat(Buffer.byteLength(code)), 256);
    const dense = modelOutput(fields, code, 256);
    const archived = modelOutput({ ...fields, output_file: '/repo/'.repeat(10) + '1.output.txt' }, code, 256);
    expect(plain.truncated).toBe(false);
    expect(dense.truncated).toBe(true);
    expect(archived.omitted_bytes).toBeGreaterThan(dense.omitted_bytes);
    expect(archived.omitted_bytes + Buffer.byteLength(archived.head + archived.tail)).toBe(Buffer.byteLength(code));
  });

  it('keeps escaped JSON within the backend budget and counts omitted source bytes', () => {
    const text = '中😀"\n\\'.repeat(5000);
    const result = modelOutput({ truncated: false, output_file: '/logs/command.txt' }, text, 10000, 10000);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(10000);
    expect(text.startsWith(result.head) && text.endsWith(result.tail)).toBe(true);
    expect(result.omitted_bytes).toBe(Buffer.byteLength(text) - Buffer.byteLength(result.head + result.tail));
  });

  it('distinguishes pagination from a zero-token preview', () => {
    expect(modelOutput({ truncated: true, output_file: null }, 'line')).toMatchObject({ truncated: true, head: 'line', tail: '', omitted_bytes: 0 });
    expect(modelOutput({ truncated: false, output_file: null }, '😀', 0)).toMatchObject({ truncated: true, head: '', tail: '', omitted_bytes: 4 });
  });

  it('retains complete output within the estimated token budget', () => {
    expect(truncateOutput('你好😀', 3)).toEqual({ output: '你好😀', truncated: false });
  });

  it('retains both ends and puts the omission marker outside the text budget', () => {
    expect(truncateOutput('abcdefghijklmnop', 2)).toEqual({ output: 'abcd…2 tokens truncated…mnop', truncated: true });
  });

  it('cuts on UTF-8 character boundaries', () => {
    expect(truncateOutput('你好😀世界', 2)).toEqual({ output: '你…2 tokens truncated…界', truncated: true });
  });

  it('supports a zero-token preview and empty output', () => {
    expect(truncateOutput('abcd', 0)).toEqual({ output: '…1 tokens truncated…', truncated: true });
    expect(truncateOutput('', 0)).toEqual({ output: '', truncated: false });
  });
});
