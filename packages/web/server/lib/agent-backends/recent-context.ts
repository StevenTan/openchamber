import type { Part, SyntheticMessage } from '@openchamber/sdk/conversations/model';
import type { ConversationStorage } from './conversation-storage.js';
import { attachmentReference, createToolTimeline, excerpt } from './tool-history.js';
import { isRecord, isString } from '../shared/object-guards.js';
import type { StoredKey } from '../agent-command/src/session-memory.js';

const RECENT_BYTES = 24_000 * 4;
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

  function add(message: HistoryEntry) {
    const user = message.role === 'user';
    const userNumber = user ? number-- : undefined;
    if (message.role === 'synthetic') {
      const kind = userContext(message.metadata);
      if (kind && message.text) {
        const line = `[context: ${kind}]\n${message.text}`;
        if (Buffer.byteLength(line) + 1 <= available()) return retain(line, true);
        const budget = Math.min(1024, available() - 80);
        if (budget > 1) retain(`[context: ${kind}, see session.messages]\n${excerpt(message.text, budget)}`, true);
        return true;
      }
      if (layer === 'recent' && !(message.origin === 'host' && message.text === '/compact') && message.text
        && !keep(`[context: ${message.origin}]\n${message.text}`)) {
        layer = 'dialogue';
        remaining += DIALOGUE_BYTES;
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
        const entry = record(call);
        if (!entry || keep(JSON.stringify(entry))) continue;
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
    const text = body.reverse().map(item => isString(item) ? item : item.reference).join('\n');
    let line = user ? `[user ${userNumber}]\n${text}` : '[assistant]\n' + excerpt(text, 768);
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
    text: () => lines.length ? header + '\n' + lines.toReversed().join('\n') : stores.length ? header : '',
  };
}

export function historicalText(value: string) {
  return '<![CDATA[' + value.replaceAll(']]>', ']]]]><![CDATA[>') + ']]>';
}
