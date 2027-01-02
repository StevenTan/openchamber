import { createRequire } from 'node:module';
import type { Part, SyntheticMessage } from '@openchamber/sdk/conversations/model';
import { splitTurnSummary } from '@openchamber/sdk/conversations/turn-summary';
import type { CheckpointSpan } from '@openchamber/sdk/conversations/http';
import type { ConversationStorage } from './conversation-storage.js';
import { attachmentReference, createToolTimeline, excerpt } from './tool-history.js';
import { budgetScriptHistory, scriptActivity, type ScriptRow } from './script-history.js';
import { isRecord, isString } from '../shared/object-guards.js';
import type { StoredKey } from '../agent-command/src/session-memory.js';

const RECENT_TOKENS = 22_000;
const PROGRESS_TOKENS = 3_000;
const REQUEST_PREVIEW_BYTES = 16 * 1024;
const DIALOGUE_TOKENS = 14_000;
const DIALOGUE_REQUEST_PER_END = 256;
const REPLY_PREVIEW_BYTES = 768;
const REQUEST_TOKENS = 4_000;
const OLDER_REQUEST_PER_END = 128;
const HISTORY_TOKENS = RECENT_TOKENS + DIALOGUE_TOKENS + REQUEST_TOKENS;
const STORE_FIELD_BYTES = 512;
type Archives = ConversationStorage['outputs'];

const load = createRequire(import.meta.url);
let encoding: typeof import('@openchamber/sdk/conversations/o200k') | undefined;
function tokenizer() {
  // SAFETY: The SDK exports the same o200k module for synchronous loading and the type import.
  return encoding ??= load('@openchamber/sdk/conversations/o200k') as typeof import('@openchamber/sdk/conversations/o200k');
}

function escapeHistory(text: string) {
  return text.replaceAll(']]>', ']]]]><![CDATA[>');
}

function rowCost(line: string) {
  return tokenizer().countText(escapeHistory(line)) + 1;
}

export function recentBlock(text: string) {
  return text ? `<recent-context>\n${historicalText(text)}\n</recent-context>` : '';
}

export function checkpointUsage(text: string, summary: string, recent: string, spans: CheckpointSpan[]) {
  return tokenizer().measureCheckpoint(text, summary, spans.map(([section, start, length]) =>
    ({ section, text: recent.slice(start, start + length) })));
}

function storedKeyLine({ key, bytes, description }: StoredKey) {
  const fits = (value: string) => Buffer.byteLength(escapeHistory(JSON.stringify(value).replaceAll('<', '\\u003c'))) <= STORE_FIELD_BYTES;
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

type Section = CheckpointSpan[0];
type HistoryLine = ScriptRow & { section: Section };
type TurnLine = HistoryLine & { index: number; cost: number; priority: 0 | 1 | 2 | 3; brief?: string };

function progressLine(item: TurnLine, budget?: number) {
  if (item.brief) return { ...item, line: item.brief, cost: rowCost(item.brief) };
  if (item.section === 'tool') return item;
  const split = item.line.indexOf('\n') + 1;
  const body = item.line.slice(split);
  const previewBytes = budget === undefined ? 768 : Math.floor(Buffer.byteLength(body) * budget / item.cost);
  const line = item.line.slice(0, split) + excerpt(body, previewBytes);
  return { ...item, line, cost: rowCost(line) };
}

function createTurnWindow() {
  const newest: TurnLine[] = [];
  const bucket = () => ({ items: new Array<TurnLine>(), tokens: 0 });
  const groups = [bucket(), bucket(), bucket()] as const;
  let count = 0;
  let tokens = 0;

  function sample(item: TurnLine) {
    if (item.priority === 3 || item.cost > PROGRESS_TOKENS) return;
    const group = groups[item.priority];
    group.items.push(item);
    group.tokens += item.cost;
    if (group.tokens > PROGRESS_TOKENS * 2) {
      group.items = group.items.filter((_, i, all) => i % 2 === 0 || i === all.length - 1);
      group.tokens = group.items.reduce((sum, row) => sum + row.cost, 0);
    }
  }

  function push(section: Section, line: string, priority: TurnLine['priority'], brief?: string, script?: ScriptRow['script']) {
    const cost = rowCost(line);
    const raw = { index: count++, section, line, cost, priority, ...brief && { brief }, ...script && { script } };
    const item = cost > RECENT_TOKENS ? progressLine(raw) : raw;
    tokens += item.cost;
    if (tokens <= RECENT_TOKENS) newest.push(item);
    else sample(progressLine(item));
  }

  function select(budget: number, capacity: number) {
    if (tokens <= budget) return newest;
    if (count === 1 && tokens <= capacity && newest[0]?.section === 'assistant') return newest;
    const kept = new Map<number, TurnLine>();
    let remaining = budget;
    for (const item of newest) {
      if (item.cost > remaining - PROGRESS_TOKENS) break;
      kept.set(item.index, item);
      remaining -= item.cost;
    }
    const outside = newest.slice(kept.size);
    const candidates = [...outside.filter(item => item.priority !== 3).map(item => progressLine(item)), ...groups.flatMap(group => group.items)];
    candidates.sort((a, b) => a.priority - b.priority || b.index - a.index);
    let progress = Math.min(remaining, PROGRESS_TOKENS);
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

  return { push, select, get tokens() { return tokens; } };
}

export function createRecentContext(sessionID: string, files: Archives, userCount: number, stores: readonly StoredKey[] = []) {
  const header = [
    'Historical messages in chronological order. Earlier requests may be completed or superseded.',
    '[user N], [assistant N] and [assistant summary N] share a user message number. Read the full turn via tools.openchamber.control with action session.messages and messageNumber N. turnLimit counts back from N.',
    `Resolve relative archive references under ${files.root}. Read images with tools.file.view_image and full arguments from input_file as needed. recorded_text may be incomplete.`,
    'Command names omit openchamber_commands_. Defaults omitted for exec_command (login=true, tty=false, yield_time_ms=10000) and write_stdin (chars="", close_stdin=false).',
    ...stores.length ? [
      'Recently used cache keys at compaction, newest first. Check await listStores() for the current list.',
      '<stored-values>',
      ...stores.map(storedKeyLine),
      '</stored-values>',
    ] : [],
  ].join('\n');
  let remaining = RECENT_TOKENS - tokenizer().countText(recentBlock(header));
  let recentRoom = remaining;
  const lines: HistoryLine[] = [];
  let layer: 'recent' | 'dialogue' | 'requests' = 'recent';
  const keep = (section: Section, line: string, cost = rowCost(line), script?: ScriptRow['script']) => {
    if (cost > remaining) return false;
    lines.push({ section, line, ...script && { script } });
    remaining -= cost;
    if (layer === 'recent') recentRoom = remaining;
    return true;
  };
  let number = userCount;
  const timeline = createToolTimeline(files);
  let turn: ReturnType<typeof createTurnWindow> | undefined = createTurnWindow();
  let original: { index: number; line: string; extra: number } | undefined;

  function retain(section: Section, line: string, request: boolean, cost = rowCost(line)) {
    if (keep(section, line, cost)) return true;
    if (layer === 'recent') {
      layer = 'dialogue';
      remaining += DIALOGUE_TOKENS;
      if (keep(section, line, cost)) return true;
    }
    if (layer === 'dialogue') {
      layer = 'requests';
      remaining += REQUEST_TOKENS;
      return !request || keep(section, line, cost);
    }
    return false;
  }

  const available = () => remaining + (layer === 'recent' ? DIALOGUE_TOKENS : 0) + (layer !== 'requests' ? REQUEST_TOKENS : 0);

  function finishTurn(requestCost = 0, shortened = false) {
    if (!turn) return;
    const room = remaining - requestCost;
    const items = turn.select(Math.max(0, room), remaining);
    const reduced = turn.tokens > room || shortened;
    for (const item of items) keep(item.section, item.line, item.cost, item.script);
    turn = undefined;
    if (reduced) {
      layer = 'dialogue';
      remaining += DIALOGUE_TOKENS;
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
          turn.push('other', line, 0);
          return true;
        }
        const cost = rowCost(line);
        if (cost <= available()) return retain('other', line, true, cost);
        const budget = Math.min(1024, available() - 80);
        if (budget > 1) retain('other', `[context: ${kind}, see session.messages]\n${excerpt(message.text, budget)}`, true);
        return true;
      }
      if (layer === 'recent' && !(message.origin === 'host' && message.text === '/compact') && message.text) {
        const line = `[context: ${message.origin}]\n${message.text}`;
        if (turn) turn.push('other', line, 2);
        else if (!keep('other', line)) {
          layer = 'dialogue';
          remaining += DIALOGUE_TOKENS;
        }
      }
      return true;
    }
    if (!user && layer === 'requests') return true;
    const id = message.id;
    const body: (string | { reference: string })[] = [];
    let summary: string | undefined;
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
        const script = result.script && scriptActivity(result.script);
        if (turn) {
          const outcome = entry.status === 'running' || entry.status === 'failed' || entry.childIssues?.length || entry.finished?.length;
          const described = part.state.input.summary || part.state.input.toolSummary;
          const line = JSON.stringify(entry);
          const brief = entry.error && rowCost(line) > PROGRESS_TOKENS
            ? JSON.stringify({ ...entry, error: excerpt(entry.error) }) : undefined;
          turn.push('tool', line, outcome ? 0 : change || entry.images?.length ? 1 : described ? 2 : 3, brief, script);
          continue;
        }
        if (keep('tool', JSON.stringify(entry), undefined, script)) continue;
      } else if (part.type === 'text') {
        if (!part.text) continue;
        if (user) { body.push(part.text); continue; }
        const final = (!parts || parts[0] === part) && message.final(part);
        const label = final && number > 0 ? `[assistant ${number}]` : '[assistant]';
        const note = part.metadata?.openchamberTurnSummary;
        const reply = isString(note) ? { text: part.text, summary: note }
          : final && part.text.includes('\n:::turn_summary') ? splitTurnSummary(part.text) : { text: part.text };
        const text = reply.text;
        if (turn) {
          turn.push('assistant', label + '\n' + text, 2);
          continue;
        }
        if (layer === 'recent' && keep('assistant', label + '\n' + text)) continue;
        if (final) {
          body.push(text);
          summary = reply.summary;
        }
      } else continue;
      if (layer === 'recent') {
        layer = 'dialogue';
        remaining += DIALOGUE_TOKENS;
      }
      break;
    }
    if (!body.length) {
      if (user) finishTurn();
      return true;
    }
    const text = body.reverse().map(item => isString(item) ? item : item.reference).join('\n');
    if (!user) {
      const suffix = number > 0 ? ' ' + number : '';
      const line = summary && Buffer.byteLength(text) > REPLY_PREVIEW_BYTES
        ? `[assistant summary${suffix}]\n${summary}`
        : `[assistant${suffix}]\n` + excerpt(text, REPLY_PREVIEW_BYTES);
      return retain('assistant', line, false);
    }
    const label = `[user ${userNumber}]`;
    let line = label + '\n' + text;
    let cost = rowCost(line);
    if (!turn && layer === 'recent' && keep('user', line, cost)) return true;
    const refs = body.flatMap(item => isString(item) ? [] : [item.reference]);
    const input = refs.length ? body.filter(isString).join('\n') : text;
    const previewLine = (preview: string) => [label, preview, ...refs].join('\n');
    if (turn) {
      const full = line;
      const fullCost = cost;
      if (Buffer.byteLength(input) > REQUEST_PREVIEW_BYTES && fullCost + turn.tokens > remaining) {
        line = previewLine(excerpt(input, REQUEST_PREVIEW_BYTES));
        cost = rowCost(line);
      }
      finishTurn(cost, line !== full);
      if (line !== full && fullCost <= HISTORY_TOKENS) {
        original = { index: lines.length, line: full, extra: fullCost - cost };
      }
    } else {
      if (layer === 'recent') {
        layer = 'dialogue';
        remaining += DIALOGUE_TOKENS;
      }
      const clip = (perEnd: number) => {
        if (cost <= perEnd * 2) return;
        const preview = tokenizer().excerptTokens(input, perEnd);
        if (preview === input) return;
        line = previewLine(preview);
        cost = rowCost(line);
      };
      if (layer === 'dialogue') {
        clip(DIALOGUE_REQUEST_PER_END);
        if (cost > remaining) {
          layer = 'requests';
          remaining += REQUEST_TOKENS;
        }
      }
      if (layer === 'requests') clip(OLDER_REQUEST_PER_END);
    }
    if (cost > available()) {
      const budget = Math.min(1024, available() - rowCost(refs.join('\n')) - 80);
      const preview = budget >= 2 ? excerpt(input, budget) : '';
      line = previewLine(preview || '[see session.messages]');
      cost = rowCost(line);
    }
    return retain('user', line, true, cost);
  }

  return {
    add,
    get layer() { return layer; },
    text(spans?: CheckpointSpan[]) {
      finishTurn();
      let room = Math.min(recentRoom, available());
      if (original && original.extra <= available()) {
        lines[original.index] = { section: 'user', line: original.line };
        room = Math.min(room, available() - original.extra);
      }
      if (!lines.length && !stores.length) return '';
      const ordered = lines.toReversed().map(item => ({ ...item }));
      budgetScriptHistory(ordered, room, rowCost, tokenizer());
      let text = [header, ...ordered.map(item => item.line)].join('\n');
      while (ordered.length && tokenizer().countText(recentBlock(text)) > HISTORY_TOKENS) {
        ordered.shift();
        text = [header, ...ordered.map(item => item.line)].join('\n');
      }
      if (!spans) return text;
      spans.push(['other', 0, header.length]);
      let start = header.length + 1;
      for (const { section, line } of ordered) {
        spans.push([section, start, line.length]);
        start += line.length + 1;
      }
      return text;
    },
  };
}

export function historicalText(value: string) {
  return '<![CDATA[' + escapeHistory(value) + ']]>';
}
