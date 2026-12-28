import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Result } from 'effect';
import type { FileCall } from './contracts.js';
import { Bom } from './vendor/bom.js';
import { Patch } from './vendor/patch.js';
import { findOccurrences, matchView } from './vendor/edit.js';
import { isMissingFileError } from '../share-pages/file-errors.js';

export interface FileChange {
  absolute: string;
  destination?: string;
  movedFrom?: string;
  file: string;
  before: string;
  after: string;
  content: string;
  status: 'added' | 'modified' | 'deleted';
}
type ResolvedCall = Exclude<FileCall, { name: 'patch' }> | { name: 'patch'; input: ReturnType<typeof parsePatch> };
type Mutation = Exclude<ResolvedCall, { name: 'view_image' }>;

export const resolveFile = (directory: string, file: string) => path.resolve(directory,
  file === '~' ? os.homedir() : file.startsWith('~/') ? path.join(os.homedir(), file.slice(2)) : file);
const resource = (directory: string, file: string) => {
  const relative = path.relative(directory, file);
  return (relative === '..' || relative.startsWith(`..${path.sep}`) ? file : relative).replaceAll(path.sep, '/');
};

export function parsePatch(text: string) {
  const leading = text.match(/^\s*/)?.[0] ?? '';
  const body = text.slice(leading.length).replace(/(?:\r?\n)+$/g, '');
  const begin = /^\s*\*\*\* Begin Patch[ \t]*\r?(?:\n|$)/.test(body) ? '' : '*** Begin Patch\n';
  const end = /(?:^|\n)\*\*\* End Patch\s*$/.test(body) ? '' : '\n*** End Patch';
  const offset = leading.split('\n').length - 1 - (begin ? 1 : 0);
  const parsed = Patch.parse(begin + body + end);
  if (Result.isFailure(parsed)) {
    const failure = parsed.failure;
    const error = failure instanceof Patch.InvalidHunkError
      ? new Patch.InvalidHunkError({ ...failure, lineNumber: failure.lineNumber + offset })
      : failure;
    throw new Patch.MatchError(`patch verification failed: ${error.message}`, error instanceof Patch.InvalidHunkError ? error.lineNumber : 1);
  }
  if (parsed.success.length === 0) throw new Patch.MatchError('patch rejected: empty patch', 1);
  return { text, hunks: parsed.success, offset };
}

export function fileCallPaths(call: ResolvedCall, directory: string) {
  const files = call.name === 'patch'
    ? call.input.hunks.flatMap(hunk => [hunk.path, ...(hunk.type === 'update' && hunk.movePath ? [hunk.movePath] : [])])
    : [call.input.path];
  return [...new Set(files.map(file => resolveFile(directory, file)))];
}

async function readOptional(file: string) {
  try { return await fs.readFile(file, 'utf8'); }
  catch (error) { if (isMissingFileError(error)) return undefined; throw error; }
}

export async function prepareFileMutation(call: Mutation, directory: string, draftText?: string): Promise<FileChange[]> {
  if (call.name === 'patch') {
    const changes: FileChange[] = [];
    const updates = new Map<string, string | null>();
    for (const hunk of call.input.hunks) {
      const absolute = resolveFile(directory, hunk.path);
      if (hunk.type === 'add') {
        const content = hunk.contents.endsWith('\n') || hunk.contents === '' ? hunk.contents : `${hunk.contents}\n`;
        changes.push({ absolute, file: resource(directory, absolute), content, before: '', after: Bom.split(content).text, status: 'added' });
        updates.set(absolute, content);
        continue;
      }
      const previous = updates.get(absolute);
      if (previous === null) throw new Error(`patch verification failed: File does not exist: ${hunk.path}`);
      const original = previous ?? await fs.readFile(absolute, 'utf8');
      const before = Bom.split(original).text;
      if (hunk.type === 'delete') {
        changes.push({ absolute, file: resource(directory, absolute), content: '', before, after: '', status: 'deleted' });
        updates.set(absolute, null);
        continue;
      }
      const update = Patch.derive(hunk.path, hunk.chunks, original, previous === undefined ? 'disk' : 'staged');
      const move = hunk.movePath ? resolveFile(directory, hunk.movePath) : absolute;
      const content = Patch.joinBom(update.content, update.bom);
      const change: FileChange = { absolute, file: resource(directory, move), before, after: update.content, content, status: 'modified' };
      if (move !== absolute) {
        change.destination = move;
        change.movedFrom = resource(directory, absolute);
        updates.set(absolute, null);
      }
      changes.push(change);
      updates.set(move, content);
    }
    return changes;
  }
  const absolute = resolveFile(directory, call.input.path);
  const original = draftText ?? await readOptional(absolute);
  const current = Bom.split(original ?? '');
  if (call.name === 'write') {
    const next = Bom.split(call.input.content);
    return [{ absolute, file: resource(directory, absolute), before: current.text, after: next.text,
      content: Bom.join(next.text, current.bom || next.bom), status: original === undefined ? 'added' : 'modified' }];
  }
  const { oldString, newString, replaceAll } = call.input;
  if (oldString === newString) throw new Error('No changes to apply: oldString and newString are identical.');
  if (oldString === '') throw new Error('oldString must not be empty. Use write to create or overwrite a file.');
  if (original === undefined) throw new Error(`File not found: ${call.input.path}`);
  const endingsOnly = oldString.replaceAll('\r', '') === newString.replaceAll('\r', '');
  const { matches, replace } = endingsOnly
    ? { matches: findOccurrences(current.text, oldString), replace: () => newString }
    : matchView(current.text, oldString, newString);
  if (matches.length === 0) throw new Error(`Could not find oldString in ${call.input.path}. It must match exactly, including whitespace and indentation.`);
  if (matches.length > 1 && replaceAll !== true) throw new Error(`Found ${matches.length} matches for oldString, but expected exactly one. Add more surrounding context to make oldString unique, or set replaceAll to true to replace every occurrence.`);
  const after = (replaceAll === true ? matches : matches.slice(0, 1)).toReversed().reduce(
    (content, match) => `${content.slice(0, match.start)}${replace(match)}${content.slice(match.end)}`, current.text);
  if (after === current.text) throw new Error(`No changes to apply: the edit leaves ${call.input.path} unchanged.`);
  return [{ absolute, file: resource(directory, absolute), before: current.text, after, content: Bom.join(after, current.bom), status: 'modified' }];
}

type RecordMutation = (file: string, effect: 'write' | 'remove' | 'create', apply: () => Promise<void>) => Promise<void>;

export async function applyFileChanges(changes: FileChange[], signal: AbortSignal, record: RecordMutation) {
  const completed: string[] = [];
  for (const change of changes) {
    signal.throwIfAborted();
    try {
      if (change.status === 'deleted') await record(change.absolute, 'remove', () => fs.unlink(change.absolute));
      else {
        const target = change.destination ?? change.absolute;
        const recased = change.destination !== undefined && target.toLowerCase() === change.absolute.toLowerCase()
          && await fs.stat(change.absolute).then(info => info.isFile(), () => false)
          && await fs.stat(target).then(() => true, () => false);
        await fs.mkdir(path.dirname(target), { recursive: true });
        if (recased) await record(change.absolute, 'remove', () => record(target, 'create', async () => {
          await fs.writeFile(change.absolute, change.content);
          await fs.rename(change.absolute, target);
        }));
        else {
          await record(target, 'write', () => fs.writeFile(target, change.content));
          if (change.destination) await record(change.absolute, 'remove', () => fs.unlink(change.absolute));
        }
      }
      completed.push(change.file);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}${completed.length ? `. Completed before failure: ${completed.join(', ')}` : ''}`, { cause: error });
    }
  }
}
