// Adapted from OpenAI Codex, codex-rs/utils/string/src/truncate.rs.
// Apache-2.0; see ../vendor/codex-LICENSE.

const APPROX_BYTES_PER_TOKEN = 4;
export const MODEL_OUTPUT_TOKENS = 4096;
export const MAX_MODEL_OUTPUT_TOKENS = 8192;

export function outputPreview(bytes: Buffer, maxBytes: number, totalBytes = bytes.length) {
  if (totalBytes <= maxBytes) return { head: bytes.toString("utf8"), tail: "", omitted_bytes: 0 };
  const leftBudget = Math.floor(maxBytes / 2);
  const rightBudget = maxBytes - leftBudget;
  let prefixEnd = leftBudget;
  let suffixStart = bytes.length - rightBudget;
  while ((bytes.readUInt8(prefixEnd) & 0xc0) === 0x80) prefixEnd--;
  while (suffixStart < bytes.length && (bytes.readUInt8(suffixStart) & 0xc0) === 0x80)
    suffixStart++;
  return {
    head: bytes.subarray(0, prefixEnd).toString("utf8"),
    tail: bytes.subarray(suffixStart).toString("utf8"),
    omitted_bytes: totalBytes - prefixEnd - (bytes.length - suffixStart),
  };
}

export function modelOutput<Fields extends { truncated: boolean; output_file: string | null; omitted_bytes?: number }>(
  fields: Fields, text: string, maxTokens = MODEL_OUTPUT_TOKENS, maxResultBytes?: number,
) {
  const bytes = Buffer.from(text);
  const render = (limit: number) => {
    const preview = outputPreview(bytes, limit);
    preview.omitted_bytes += fields.omitted_bytes ?? 0;
    return { ...fields, ...preview, truncated: fields.truncated || preview.omitted_bytes > 0 };
  };
  const budget = Math.min(maxTokens, MAX_MODEL_OUTPUT_TOKENS) * APPROX_BYTES_PER_TOKEN;
  let high = Math.min(bytes.length, budget, maxResultBytes ?? Infinity);
  const result = render(high);
  if (!maxResultBytes || Buffer.byteLength(JSON.stringify(result)) <= maxResultBytes) return result;

  let low = 0;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(render(mid))) <= maxResultBytes) low = mid;
    else high = mid;
  }
  return render(low);
}

export function truncateOutput(text: string, maxTokens: number) {
  const maxBytes = maxTokens * APPROX_BYTES_PER_TOKEN;
  if (Buffer.byteLength(text) <= maxBytes) return { output: text, truncated: false };
  const bytes = Buffer.from(text);
  const { head, tail } = outputPreview(bytes, maxBytes);
  const removedTokens = Math.ceil((bytes.length - maxBytes) / APPROX_BYTES_PER_TOKEN);
  const marker = `…${removedTokens} tokens truncated…`;
  return {
    output: head + marker + tail,
    truncated: true,
  };
}
