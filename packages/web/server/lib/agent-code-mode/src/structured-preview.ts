import { Predicate, Schema } from 'effect';
import { modelOutput, modelOutputBudget, outputPreview } from '../../agent-command/src/output.js';
import type { scriptOutput } from './execution.js';

// Adapted from MiniMax Code's structured-return strategy.
const min = { string: 16, items: 2, keys: 2, depth: 1 };
const marker = '…[cut]…';

class NumberLiteral {
  readonly source: string;
  constructor(source: string) { this.source = source; }
}

type PreviewValue = null | boolean | number | string | NumberLiteral | readonly PreviewValue[] | { readonly [key: string]: PreviewValue };

function isPreviewArray(value: PreviewValue): value is readonly PreviewValue[] {
  return Array.isArray(value);
}

function parseContainer(text: string): PreviewValue | undefined {
  if (!/^\s*[[{]/.test(text)) return;
  try {
    return JSON.parse(text, (_key, value: PreviewValue, context?: { source?: string }) => {
      if (Predicate.isNumber(value) && context?.source && String(value) !== context.source) {
        return new NumberLiteral(context.source);
      }
      return value;
    });
  } catch {
    return;
  }
}

function shorten(root: PreviewValue, notes: string, budget: number, fits: (head: string, notes: string) => boolean) {
  const limits = { string: budget, items: budget, keys: budget, depth: 512 };
  const strings = new Map<string, { bytes: Buffer; nested: PreviewValue | undefined }>();
  const keys = new WeakMap<object, string[]>();

  function clip(value: string, depth: number, embedded: number): string {
    if (value.length <= min.string / 4) return value;
    let cached = strings.get(value);
    if (!cached) {
      const bytes = Buffer.from(value);
      cached = { bytes, nested: bytes.length > min.string && embedded < 4 ? parseContainer(value) : undefined };
      strings.set(value, cached);
    }
    const { bytes, nested } = cached;
    if (bytes.length <= limits.string) return value;
    if (nested && embedded < 4) {
      const before = remaining;
      const inner = render(nested, depth + 1, embedded + 1);
      remaining = before;
      return inner;
    }
    if (bytes.length <= 256 && !/\s/u.test(value)) return value;
    const { head, tail } = outputPreview(bytes, limits.string - Buffer.byteLength(marker));
    return head + marker + tail;
  }

  const overBudget = Symbol();
  let remaining = 0;
  function render(value: PreviewValue, depth: number, embedded: number): string {
    if (!Predicate.isObjectKeyword(value) || value instanceof NumberLiteral) {
      const part = value instanceof NumberLiteral ? value.source
        : JSON.stringify(Predicate.isString(value) ? clip(value, depth, embedded) : value);
      remaining -= Buffer.byteLength(part);
      if (remaining < 0) throw overBudget;
      return part;
    }
    const array = isPreviewArray(value);
    let names = keys.get(value);
    if (!array && !names) {
      names = Object.keys(value);
      keys.set(value, names);
    }
    const length = array ? value.length : names?.length ?? 0;
    if (length && depth >= limits.depth) return JSON.stringify(array ? `[array of ${length} items]` : `[object with ${length} keys]`);
    const cap = array ? limits.items : limits.keys;
    const parts: string[] = [];
    for (let i = 0; i < length; i++) {
      if (--remaining < 0) throw overBudget;
      if (length > cap && i === Math.ceil(cap / 2)) {
        const count = length - cap;
        if (names) {
          let key = '…';
          while (Object.hasOwn(value, key)) key += '…';
          parts.push(`"${key}":"[${count} keys omitted]"`);
        } else {
          parts.push(`"[${count} items omitted]"`);
        }
        i += count;
      }
      const key = names ? names[i] : i;
      if (key === undefined) throw overBudget;
      const prefix = names ? JSON.stringify(key) + ':' : '';
      remaining -= Buffer.byteLength(prefix);
      const child = array ? value[i] : value[key];
      if (child === undefined) throw overBudget;
      parts.push(prefix + render(child, depth + 1, embedded));
    }
    return array ? '[' + parts.join(',') + ']' : '{' + parts.join(',') + '}';
  }

  let best: { head: string; notes: string } | undefined;
  const tryLimits = () => {
    remaining = budget;
    try {
      const head = render(root, 0, 0);
      const clipped = clip(notes, 0, 0);
      if (Buffer.byteLength(head) + noteBytes(clipped) > budget || !fits(head, clipped)) return false;
      best = { head, notes: clipped };
      return true;
    } catch (error) {
      if (error !== overBudget) throw error;
      return false;
    }
  };

  const stages = ['string', 'items', 'keys', 'depth'] as const;
  const original = { ...limits };
  for (const stage of stages) {
    limits[stage] = min[stage];
    if (tryLimits()) break;
  }
  if (!best) return;
  for (const stage of [...stages].reverse()) {
    let low = limits[stage];
    let high = original[stage];
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      limits[stage] = middle;
      if (tryLimits()) low = middle;
      else high = middle - 1;
    }
    limits[stage] = low;
  }
  return best;
}

const noteBytes = (notes: string) => notes ? Buffer.byteLength(notes) + 2 : 0;
const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

export function scriptModelOutput<Fields extends Parameters<typeof modelOutput>[0]>(
  fields: Fields, { text, value, notes }: ReturnType<typeof scriptOutput>, maxTokens?: number, maxResultBytes?: number,
) {
  if (value === undefined) return modelOutput(fields, text, maxTokens, maxResultBytes);
  const budget = modelOutputBudget(maxTokens, maxResultBytes);
  const bytes = Buffer.byteLength(text);
  if (bytes <= budget.maxBytes) {
    const full = { ...fields, value, ...notes && { notes }, omitted_bytes: 0 };
    if (budget.fits(JSON.stringify(full))) return full;
  }

  const root = Predicate.isObjectKeyword(value) ? value : Predicate.isString(value) && parseContainer(value);
  if (root && budget.maxBytes > 0) {
    const preview = (head: string, clipped: string) => ({
      ...fields, truncated: true, value: Predicate.isString(value) ? head : parseJson(head),
      ...clipped && { notes: clipped }, omitted_bytes: bytes - Buffer.byteLength(head) - noteBytes(clipped),
    });
    const result = shorten(root, notes, Math.min(bytes, budget.maxBytes), (head, clipped) =>
      budget.fits(JSON.stringify(preview(head, clipped))));
    if (result) return preview(result.head, result.notes);
  }
  return modelOutput(fields, text, maxTokens, maxResultBytes);
}
