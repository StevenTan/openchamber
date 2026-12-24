import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Part } from '@openchamber/sdk/conversations/model';
import type { ConversationStorage } from './conversation-storage.js';
import { archivePath, excerpt, toolHistory } from './tool-history.js';
import { isString } from '../shared/object-guards.js';
import type { StoredKey } from '../agent-command/src/session-memory.js';

const RECENT_BYTES = 30_000 * 4;
const DIALOGUE_BYTES = 8_000 * 4;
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

function attachmentPath(url: string) {
  if (!url.startsWith('file:')) return url;
  try { return fileURLToPath(url); }
  catch { return url; }
}

interface HistoryEntry {
  id: string;
  role: 'user' | 'assistant' | 'synthetic';
  text?: string;
  origin?: string;
  parts(recent: boolean): Iterable<Part>;
  final(part: Part): boolean;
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

  function add(message: HistoryEntry) {
    const user = message.role === 'user';
    const userNumber = user ? number-- : undefined;
    if (!user && layer === 'requests') return true;
    if (message.role === 'synthetic') {
      if (layer === 'recent' && !(message.origin === 'host' && message.text === '/compact') && message.text
        && !keep(`[context: ${message.origin}]\n${message.text}`)) {
        layer = 'dialogue';
        remaining += DIALOGUE_BYTES;
      }
      return true;
    }
    const id = message.id;
    const body: string[] = [];
    for (const part of message.parts(layer === 'recent')) {
      if (part.type === 'file' && user) {
        const file = part.url.startsWith('data:') ? files.attachment(sessionID, id, part) : attachmentPath(part.url);
        const location = file ? archivePath(files.root, file) : 'unavailable';
        if (part.mime.startsWith('image/')) body.push(`[image: ${location}]`);
        else body.push(JSON.stringify({ attachment: part.filename ?? (file && path.basename(file)), mime: part.mime, path: location }));
        continue;
      }
      if (part.type === 'tool') {
        if (layer !== 'recent' || (part.state.status !== 'completed' && part.state.status !== 'error')) continue;
        if (isString(part.state.metadata?.codeModeParent)) continue;
        const call = { ...part, sessionID, messageID: id };
        if (keep(JSON.stringify(toolHistory(call, files.archive(call), files.root)))) continue;
      } else if (part.type === 'text') {
        const text = part.text;
        if (!text) continue;
        if (user) { body.push(text); continue; }
        if (layer === 'recent' && keep('[assistant]\n' + text)) continue;
        if (message.final(part)) body.push(text);
      } else continue;
      if (layer === 'recent') {
        layer = 'dialogue';
        remaining += DIALOGUE_BYTES;
      }
      break;
    }
    if (!body.length) return true;
    const text = body.reverse().join('\n');
    const line = user ? `[user ${userNumber}]\n${text}` : '[assistant]\n' + excerpt(text);
    if (keep(line)) return true;
    if (layer === 'recent') {
      layer = 'dialogue';
      remaining += DIALOGUE_BYTES;
      if (keep(line)) return true;
    }
    if (layer === 'dialogue') {
      layer = 'requests';
      remaining += REQUEST_BYTES;
      return !user || keep(line);
    }
    return false;
  }

  return {
    add,
    get layer() { return layer; },
    text: () => lines.length ? header + '\n' + lines.toReversed().join('\n') : stores.length ? header : '',
  };
}

export function historicalText(value: string) {
  return '<![CDATA[' + value.replaceAll(']]>', ']]]]><![CDATA[>') + ']]>';
}
