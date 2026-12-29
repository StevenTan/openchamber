import type { Part, SyntheticMessage } from '@openchamber/sdk/conversations/model';
import type { ConversationStorage } from './conversation-storage.js';
import { attachmentReference, createToolTimeline, excerpt } from './tool-history.js';
import { isRecord, isString } from '../shared/object-guards.js';
import type { StoredKey } from '../agent-command/src/session-memory.js';

const RECENT_BYTES = 24_000 * 4;
const PROGRESS_BYTES = 3_000 * 4;
const REQUEST_PREVIEW_BYTES = 16 * 1024;
const DIALOGUE_BYTES = 14_000 * 4;
const REQUEST_BYTES = 2_000 * 4;
const STORE_FIELD_BYTES = 512;
type Archives = ConversationStorage['outputs'];

function storedKeyLine({ key, bytes, description }: StoredKey) {
  const fits = (value: string) => Buffer.byteLength(JSON.stringify(value).replaceAll('<', '\\u003c')) <= STORE_FIELD_BYTES;
  return JSON.stringify({
    ...fits(key) ? { key } : { keyOmitted: true },
    bytes,
    ...description !== undefined && (fits(description) ? { description } : { descriptionOmitted: true }),
  }).replaceAll('<', '\\u003c');
}

export function userContext(metadata: SyntheticMessage['metadata']) {
  if (!metadata) return;
  if (isRecord(metadata.openchamberContext)) return 'reference';
  if (metadata.source === 'openchamber-async-question') return 'answer';
}

interface HistoryEntry {
  id: string;
  role: 'user' | 'assistant' | 'synthetic';
  text?: string;
  origin?: string;
  metadata?: SyntheticMessage['metadata'];
  parts(recent: boolean): Iterable<Part>;
  final(part: Part): boolean;
}

type TurnLine = { index: number; line: string; cost: number; priority: 0 | 1 | 2 | 3; brief?: string };

function progressLine(item: TurnLine, previewBytes = 768) {
  if (item.brief) return { ...item, line: item.brief, cost: Buffer.byteLength(item.brief) + 1 };
  if (!item.line.startsWith('[') || item.cost <= previewBytes) return item;
  const split = item.line.indexOf('\n') + 1;
  const line = item.line.slice(0, split) + excerpt(item.line.slice(split), previewBytes);
  return { ...item, line, cost: Buffer.byteLength(line) + 1 };
}

function createTurnWindow() {
  const newest: TurnLine[] = [];
  const bucket = () => ({ items: new Array<TurnLine>(), bytes: 0 });
  const groups = [bucket(), bucket(), bucket()] as const;
  let count = 0;
  let bytes = 0;

  function sample(item: TurnLine) {
    if (item.priority === 3 || item.cost > PROGRESS_BYTES) return;
    const group = groups[item.priority];
    group.items.push(item);
    group.bytes += item.cost;
    if (group.bytes > PROGRESS_BYTES * 2) {
      group.items = group.items.filter((_, i, all) => i % 2 === 0 || i === all.length - 1);
      group.bytes = group.items.reduce((sum, row) => sum + row.cost, 0);
    }
  }

  function push(line: string, priority: TurnLine['priority'], brief?: string) {
    const cost = Buffer.byteLength(line) + 1;
    const raw = { index: count++, line, cost, priority, ...brief && { brief } };
    const item = cost > RECENT_BYTES ? progressLine(raw) : raw;
    bytes += item.cost;
    if (bytes <= RECENT_BYTES) newest.push(item);
    else sample(progressLine(item));
  }

  function select(budget: number, capacity: number) {
    if (bytes <= budget) return newest;
    if (count === 1 && bytes <= capacity && newest[0]?.line.startsWith('[assistant]')) return newest;
    const kept = new Map<number, TurnLine>();
    let remaining = budget;
    for (const item of newest) {
      if (item.cost > remaining - PROGRESS_BYTES) break;
      kept.set(item.index, item);
      remaining -= item.cost;
    }
    const outside = newest.slice(kept.size);
    const candidates = [...outside.filter(item => item.priority !== 3).map(item => progressLine(item)), ...groups.flatMap(group => group.items)];
    candidates.sort((a, b) => a.priority - b.priority || b.index - a.index);
    let progress = Math.min(remaining, PROGRESS_BYTES);
    for (const item of candidates) {
      if (item.cost > progress) continue;
      kept.set(item.index, item);
      remaining -= item.cost;
      progress -= item.cost;
    }
    for (const item of outside) {
      const existing = kept.get(item.index)?.cost ?? 0;
      const space = remaining + existing;
      const row = item.cost > space && space > 80 ? progressLine(item, space - 80) : item;
      if (row.cost > space || row.cost <= existing) continue;
      kept.set(item.index, row);
      remaining -= row.cost - existing;
    }
    return [...kept.values()].sort((a, b) => a.index - b.index);
  }

  return { push, select, get bytes() { return bytes; } };
}

export function createRecentContext(sessionID: string, files: Archives, userCount: number, stores: readonly StoredKey[] = []) {
  const header = [
    'Historical messages in chronological order. Earlier requests may be completed or superseded.',
    'For [user N], read the turn via Code Mode tools.openchamber.control with action session.messages and messageNumber N. turnLimit counts back from N.',
    `Resolve relative archive references under ${files.root}. Read images with tools.file.view_image and full arguments from input_file as needed. recorded_text may be incomplete.`,
    'Command names omit openchamber_commands_. Defaults omitted for exec_command (login=true, tty=false, yield_time_ms=10000) and write_stdin (chars="", close_stdin=false).',
    ...stores.length ? [
      'Recently used cache keys at compaction, newest first. Check await listStores() for the current list.',
      '<stored-values>',
      ...stores.map(storedKeyLine),
      '</stored-values>',
    ] : [],
  ].join('\n');
  let remaining = RECENT_BYTES - Buffer.byteLength(header) - 1;
  const lines: string[] = [];
  let layer: 'recent' | 'dialogue' | 'requests' = 'recent';
  const keep = (line: string) => {
    const cost = Buffer.byteLength(line) + 1;
    if (cost > remaining) return false;
    lines.push(line);
    remaining -= cost;
    return true;
  };
  let number = userCount;
  const timeline = createToolTimeline(files);
  let turn: ReturnType<typeof createTurnWindow> | undefined = createTurnWindow();
  let original: { index: number; line: string; extra: number } | undefined;

  function retain(line: string, request: boolean) {
    if (keep(line)) return true;
    if (layer === 'recent') {
      layer = 'dialogue';
      remaining += DIALOGUE_BYTES;
      if (keep(line)) return true;
    }
    if (layer === 'dialogue') {
      layer = 'requests';
      remaining += REQUEST_BYTES;
      return !request || keep(line);
    }
    return false;
  }

  const available = () => remaining + (layer === 'recent' ? DIALOGUE_BYTES : 0) + (layer !== 'requests' ? REQUEST_BYTES : 0);

  function finishTurn(request: string, full = request) {
    if (!turn) return;
    const room = remaining - (request ? Buffer.byteLength(request) + 1 : 0);
    const items = turn.select(Math.max(0, room), remaining);
    const reduced = turn.bytes > room || request !== full;
    for (const item of items) keep(item.line);
    turn = undefined;
    if (reduced) {
      layer = 'dialogue';
      remaining += DIALOGUE_BYTES;
    }
  }

  function add(message: HistoryEntry) {
    const user = message.role === 'user';
    const userNumber = user ? number-- : undefined;
    if (message.role === 'synthetic') {
      const kind = userContext(message.metadata);
      if (kind && message.text) {
        const line = `[context: ${kind}]\n${message.text}`;
        if (turn) {
          turn.push(line, 0);
          return true;
        }
        if (Buffer.byteLength(line) + 1 <= available()) return retain(line, true);
        const budget = Math.min(1024, available() - 80);
        if (budget > 1) retain(`[context: ${kind}, see session.messages]\n${excerpt(message.text, budget)}`, true);
        return true;
      }
      if (layer === 'recent' && !(message.origin === 'host' && message.text === '/compact') && message.text) {
        const line = `[context: ${message.origin}]\n${message.text}`;
        if (turn) turn.push(line, 2);
        else if (!keep(line)) {
          layer = 'dialogue';
          remaining += DIALOGUE_BYTES;
        }
      }
      return true;
    }
    if (!user && layer === 'requests') return true;
    const id = message.id;
    const body: (string | { reference: string })[] = [];
    const source = message.parts(layer === 'recent');
    const parts = !user && layer === 'recent' ? Array.from(source) : undefined;
    const record = parts && timeline(parts.filter(part => part.type === 'tool'));
    for (const part of parts ?? source) {
      if (part.type === 'file' && user) {
        const file = attachmentReference({ ...part, sessionID, messageID: id }, files.attachment, files.root);
        const reference = part.mime.startsWith('image/') ? `[image: ${file.path}]`
          : JSON.stringify({ attachment: file.filename, mime: file.mime, path: file.path });
        body.push({ reference });
        continue;
      }
      if (part.type === 'tool') {
        if (!record || (part.state.status !== 'completed' && part.state.status !== 'error')) continue;
        if (isString(part.state.metadata?.codeModeParent)) continue;
        const call = { ...part, sessionID, messageID: id };
        const result = record(call);
        if (!result) continue;
        const { entry, change } = result;
        if (turn) {
          const outcome = entry.status === 'running' || entry.status === 'failed' || entry.childIssues?.length || entry.finished?.length;
          const described = part.state.input.summary || part.state.input.toolSummary;
          const line = JSON.stringify(entry);
          const brief = entry.error && Buffer.byteLength(line) > PROGRESS_BYTES
            ? JSON.stringify({ ...entry, error: excerpt(entry.error) }) : undefined;
          turn.push(line, outcome ? 0 : change || entry.images?.length ? 1 : described ? 2 : 3, brief);
          continue;
        }
        if (keep(JSON.stringify(entry))) continue;
      } else if (part.type === 'text') {
        const text = part.text;
        if (!text) continue;
        if (user) { body.push(text); continue; }
        if (turn) {
          turn.push('[assistant]\n' + text, 2);
          continue;
        }
        if (layer === 'recent' && keep('[assistant]\n' + text)) continue;
        if (message.final(part)) body.push(text);
      } else continue;
      if (layer === 'recent') {
        layer = 'dialogue';
        remaining += DIALOGUE_BYTES;
      }
      break;
    }
    if (!body.length) {
      if (user) finishTurn('');
      return true;
    }
    const text = body.reverse().map(item => isString(item) ? item : item.reference).join('\n');
    let line = user ? `[user ${userNumber}]\n${text}` : '[assistant]\n' + excerpt(text, 768);
    if (user && turn) {
      const full = line;
      const refs = body.flatMap(item => isString(item) ? [] : [item.reference]);
      const input = body.filter(isString).join('\n');
      if (Buffer.byteLength(input) > REQUEST_PREVIEW_BYTES && Buffer.byteLength(full) + 1 + turn.bytes > remaining) {
        line = [`[user ${userNumber}]`, excerpt(input, REQUEST_PREVIEW_BYTES), ...refs].join('\n');
      }
      finishTurn(line, full);
      if (line !== full && Buffer.byteLength(full) <= RECENT_BYTES + DIALOGUE_BYTES + REQUEST_BYTES) {
        original = { index: lines.length, line: full, extra: Buffer.byteLength(full) - Buffer.byteLength(line) };
      }
    }
    if (user && Buffer.byteLength(line) + 1 > available()) {
      const refs = body.flatMap(item => isString(item) ? [] : [item.reference]).join('\n');
      const budget = Math.min(1024, available() - Buffer.byteLength(refs) - 80);
      const preview = budget >= 2 ? excerpt(body.filter(isString).join('\n'), budget) : '';
      line = [`[user ${userNumber}]`, preview || '[see session.messages]', refs].filter(Boolean).join('\n');
    }
    return retain(line, user);
  }

  return {
    add,
    get layer() { return layer; },
    text() {
      finishTurn('');
      if (original && original.extra <= available()) lines[original.index] = original.line;
      return lines.length ? header + '\n' + lines.toReversed().join('\n') : stores.length ? header : '';
    },
  };
}

export function historicalText(value: string) {
  return '<![CDATA[' + value.replaceAll(']]>', ']]]]><![CDATA[>') + ']]>';
}
