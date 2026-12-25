import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FilePart, JsonValue, ToolPart } from '@openchamber/sdk/conversations/model';
import { isRecord, isString } from '../shared/object-guards.js';
import type { ConversationStorage } from './conversation-storage.js';

export function excerpt(text: string, budget = 512) {
  const bytes = Buffer.from(text);
  if (bytes.length <= budget) return text;
  let end = Math.floor(budget / 2);
  let start = bytes.length - end;
  while ((bytes.readUInt8(end) & 0xc0) === 0x80) end--;
  while (start < bytes.length && (bytes.readUInt8(start) & 0xc0) === 0x80) start++;
  const preview = bytes.toString('utf8', 0, end) + `…[${start - end} bytes omitted]…` + bytes.toString('utf8', start);
  return Buffer.byteLength(preview) < bytes.length ? preview : text;
}

export function archivePath(root: string | undefined, file: string) {
  return root && file.startsWith(root + path.sep) ? path.relative(root, file).split(path.sep).join('/') : file;
}

export function attachmentReference(part: FilePart, save?: ConversationStorage['outputs']['attachment'], root?: string) {
  let file: string | undefined = part.url;
  if (file.startsWith('data:')) file = save?.(part.sessionID, part.messageID, part);
  else if (file.startsWith('file:')) {
    try { file = fileURLToPath(file); }
    catch { file = part.url; }
  }
  const filename = part.filename ?? (file && path.basename(file));
  return { ...filename && { filename }, mime: part.mime, path: file ? archivePath(root, file) : 'unavailable' };
}

function structuredResult(output: string) {
  try {
    const result: unknown = JSON.parse(output);
    if (isRecord(result)) return result;
  } catch {
    return undefined;
  }
}

function preview(text: string) {
  return Buffer.byteLength(text) <= 512 ? text : excerpt(text, 470);
}

export function clip(value: string, max: number | undefined) {
  if (max === undefined || value.length <= max) return value;
  let end = 0;
  for (const character of value) {
    if (max === 0) break;
    end += character.length;
    max--;
  }
  return value.slice(0, end);
}

function outcome(tool: string, state: ToolPart['state']) {
  if (state.status === 'error') {
    const code = state.metadata?.exit_code;
    return { status: 'failed', error: state.error, ...code !== undefined && { exit_code: code } };
  }
  if (state.status !== 'completed') return { status: state.status };
  const metadata = state.metadata;
  const control = metadata?.openchamber;
  if (tool === 'openchamber_execute' || tool === 'openchamber_control' || isRecord(control)) {
    const result = structuredResult(state.output);
    if (result?.ok === false || (isRecord(control) && control.ok === false)) {
      const error = result?.error;
      if (isRecord(error) && isString(error.message)) return { status: 'failed', error: error.message };
      const text = isString(result?.head) ? result.head.split('\n\nLogs:\n', 1)[0] : state.output;
      return { status: 'failed', error: text };
    }
  }
  if (tool !== 'exec_command' && tool !== 'write_stdin') return { status: 'success' };
  const script = isString(metadata?.codeModeParent);
  const result = script ? undefined : structuredResult(state.output);
  if ((metadata?.status ?? result?.status) === 'running') {
    const sessionID = metadata?.session_id ?? result?.session_id;
    return { status: 'running', ...sessionID !== undefined && { session_id: sessionID } };
  }
  const code = metadata?.exit_code ?? result?.exit_code;
  const exit = code !== undefined ? { exit_code: code } : {};
  const signal = script ? metadata.signal : result?.signal;
  if (!signal && (code === 0 || code == null)) return { status: code === 0 ? 'success' : 'completed', ...exit };
  const diagnostic = (script ? state.output : isString(result?.output) ? result.output : [result?.head, result?.tail].filter(isString).join('\n')).trim();
  return { status: 'failed', ...exit, ...signal !== undefined && { signal }, ...diagnostic && { diagnostic: excerpt(diagnostic) } };
}

interface ShortenedInput {
  inputTruncated?: true;
  input_file?: string;
}

export interface ChildIssue {
  index: number;
  tool: string;
  status: 'running' | 'failed';
  session_id?: JsonValue;
  exit_code?: JsonValue;
  signal?: JsonValue;
}

export function childIssues(parts: ToolPart[]) {
  const groups = new Map<string, ChildIssue[]>();
  const counts = new Map<string, number>();
  for (const { state, tool: name } of parts) {
    if (state.status === 'pending') continue;
    const metadata = state.metadata;
    const parent = metadata?.codeModeParent;
    if (!isString(parent)) continue;
    const index = (counts.get(parent) ?? 0) + 1;
    counts.set(parent, index);
    const tool = name.replace(/^openchamber_commands_/, '');
    const command = tool === 'exec_command' || tool === 'write_stdin';
    const id = command ? metadata?.session_id ?? state.input.session_id : undefined;
    const issues = groups.get(parent) ?? [];
    if (id != null) {
      const previous = issues.findIndex(issue => issue.status === 'running' && issue.session_id === id);
      if (previous >= 0) issues.splice(previous, 1);
    }
    const exit = command ? metadata?.exit_code : undefined;
    const signal = command ? metadata?.signal : undefined;
    const { status } = outcome(tool, state);
    if (status !== 'running' && status !== 'failed') continue;
    issues.push({ index, tool, status,
      ...id != null && { session_id: id }, ...exit != null && { exit_code: exit }, ...signal != null && { signal } });
    groups.set(parent, issues);
  }
  return groups;
}

export function toolHistory(part: ToolPart, refs: ReturnType<ConversationStorage['outputs']['archive']>, root?: string, max?: number, issues?: ChildIssue[]) {
  const tool = part.tool.replace(/^openchamber_commands_/, '');
  const input = { ...part.state.input };
  const reading = root === undefined;
  if (reading) delete input.toolSummary;
  if (tool === 'exec_command') {
    if (input.login === true) delete input.login;
    if (input.tty === false) delete input.tty;
    if (input.yield_time_ms === 10_000) delete input.yield_time_ms;
  }
  if (tool === 'write_stdin') {
    if (input.chars === '') delete input.chars;
    if (input.close_stdin === false) delete input.close_stdin;
  }
  const shortened: ShortenedInput = {};
  const shorten = (value: JsonValue, key = ''): JsonValue => {
    if (Array.isArray(value)) return value.map(item => shorten(item, key));
    if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, shorten(item, name)]));
    if (!isString(value)) return value;
    const long = (reading || refs?.inputFile) && Buffer.byteLength(value) > 768
      && !/path|workdir|session_id|filename|url/i.test(key);
    const result = clip(long ? excerpt(value, 384) : value, max);
    if (result !== value) {
      if (reading) shortened.inputTruncated = true;
      if (refs?.inputFile) shortened.input_file = archivePath(root, refs.inputFile);
    }
    return result;
  };
  const args = max === 0 ? undefined : shorten(input);
  const result = outcome(tool, part.state);
  const diagnostic = 'diagnostic' in result ? result.diagnostic : undefined;
  const output = part.state.status === 'completed' || part.state.status === 'error' ? part.state.output : undefined;
  const details = (text: string) => reading ? clip(preview(text), max) : text;
  return {
    tool, ...args && { input: args }, ...result,
    ...issues?.length && { status: result.status === 'success' ? 'completed' : result.status, childIssues: issues },
    ...result.error !== undefined && { error: details(result.error) },
    ...diagnostic !== undefined && { diagnostic: details(diagnostic) },
    ...shortened,
    ...refs?.outputFile && { output_file: archivePath(root, refs.outputFile) },
    ...refs?.recordedOnly && refs.outputFile && { output_scope: 'recorded_text' },
    ...refs?.images.length && { images: refs.images.map(file => archivePath(root, file)) },
    ...reading && !refs?.outputFile && output && !diagnostic && output !== result.error && max !== 0 && { preview: details(output) },
  };
}
