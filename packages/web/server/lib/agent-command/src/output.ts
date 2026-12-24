// Adapted from OpenAI Codex, codex-rs/utils/string/src/truncate.rs.
// Apache-2.0; see ../vendor/codex-LICENSE.

const APPROX_BYTES_PER_TOKEN = 4;
export const MODEL_OUTPUT_TOKENS = 4096;
export const MAX_MODEL_OUTPUT_TOKENS = 8192;

const MIN_ENVELOPE_TOKENS = 128;

function fitsEstimatedTokens(json: string, limit: number) {
  let cost = 0;
  for (const [run] of json.matchAll(/[a-zA-Z]+|\d+| +|[^a-zA-Z0-9 \u0080-\u{10ffff}]+|./gu)) {
    if (run.charCodeAt(0) > 127) cost += run.length;
    else if (run.startsWith(" ")) cost += Math.ceil((run.length - 1) / 64);
    else if (/^\d/.test(run)) cost += 1.15 * Math.ceil(run.length / 3);
    else if (/^[a-zA-Z]/.test(run)) {
      cost += 0.7 + 0.06 * run.length + 0.75 * (run.match(/[a-z][A-Z]/g)?.length ?? 0);
    } else cost += Math.max(0.75 + 0.2 * run.length, run.length / 2);
    if (cost > limit) return false;
  }
  return true;
}

export function modelOutputBudget(maxTokens = MODEL_OUTPUT_TOKENS, maxResultBytes?: number) {
  const tokens = Math.min(maxTokens, MAX_MODEL_OUTPUT_TOKENS);
  return {
    maxBytes: Math.min(tokens * APPROX_BYTES_PER_TOKEN, maxResultBytes ?? Infinity),
    fits: (json: string) => (maxResultBytes === undefined || Buffer.byteLength(json) <= maxResultBytes)
      && fitsEstimatedTokens(json, Math.max(MIN_ENVELOPE_TOKENS, tokens)),
  };
}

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
  const budget = modelOutputBudget(maxTokens, maxResultBytes);
  let high = Math.min(bytes.length, budget.maxBytes);
  const result = render(high);
  if (budget.fits(JSON.stringify(result))) return result;

  let low = 0;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (budget.fits(JSON.stringify(render(mid)))) low = mid;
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
