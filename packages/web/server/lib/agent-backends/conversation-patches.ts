import { createHash } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';
import { z } from 'zod';
import type { MessageRecord } from '@openchamber/sdk/conversations/http';
import type { SqliteConnection } from '../message-search/sqlite.js';

const fileSchema = z.object({ patch: z.string().optional(), patchRef: z.string().optional(), patchHeader: z.string().optional(), patchChars: z.number().optional() }).catchall(z.json());
export const patchFilesSchema = z.array(fileSchema);
type PatchFile = z.infer<typeof fileSchema>;
export const MAX_PATCH_BYTES = 2 * 1024 * 1024;

export function omitPatch(file: PatchFile, reason: 'size' | 'expired'): PatchFile {
  const { patch: _patch, patchRef: _ref, patchHeader: _header, patchChars: _chars, ...summary } = file;
  return { ...summary, patchOmitted: reason };
}

export function storePatches(db: SqliteConnection, files: readonly PatchFile[]): PatchFile[] {
  return files.map(file => {
    if (!file.patch || file.patchRef) return file;
    if (Buffer.byteLength(file.patch, 'utf8') > MAX_PATCH_BYTES) return omitPatch(file, 'size');
    const { patch, ...rest } = file;
    const hunk = patch.indexOf('@@ ');
    const header = hunk < 0 ? patch : patch.slice(0, hunk);
    const body = hunk < 0 ? '' : patch.slice(hunk);
    const hash = createHash('sha256').update(body).digest('hex');
    if (!db.get('SELECT id FROM patch_contents WHERE id = ?', [hash])) {
      db.run('INSERT INTO patch_contents(id, data) VALUES (?, ?)', [hash, deflateSync(body)]);
    }
    return { ...rest, patchRef: hash, patchHeader: header, patchChars: patch.length };
  });
}

export function readPatches(db: SqliteConnection, files: readonly PatchFile[]): PatchFile[] {
  return files.map(file => {
    if (!file.patchRef) return file;
    const { patchRef, patchHeader, patchChars: _chars, ...rest } = file;
    const row = db.get('SELECT data FROM patch_contents WHERE id = ?', [patchRef]);
    const bytes = z.instanceof(Uint8Array).parse(row?.data);
    return { ...rest, patch: (patchHeader ?? '') + inflateSync(bytes).toString('utf8') };
  });
}

export function storeMessagePatches(db: SqliteConnection, record: MessageRecord): MessageRecord {
  return { ...record, parts: record.parts.map(part => {
    if (part.type !== 'tool' || part.state.status === 'pending' || !part.state.metadata?.openchamberActivityID || !part.state.metadata.files) return part;
    return { ...part, state: { ...part.state, metadata: { ...part.state.metadata, files: storePatches(db, patchFilesSchema.parse(part.state.metadata.files)) } } };
  }) };
}

export function readMessagePatches(db: SqliteConnection, record: MessageRecord, whole: boolean): MessageRecord {
  return { ...record, parts: record.parts.map(part => {
    if (part.type !== 'tool' || part.state.status === 'pending' || !part.state.metadata?.openchamberActivityID || !part.state.metadata.files) return part;
    const files = patchFilesSchema.parse(part.state.metadata.files);
    const chars = files.reduce((sum, file) => sum + (file.patchChars ?? 0), 0);
    const metadata = { ...part.state.metadata };
    if (whole || chars <= 40_000) {
      metadata.files = readPatches(db, files);
      delete metadata.openchamberContentShell;
    } else {
      metadata.files = files.map(({ patchRef: _ref, patchHeader: _header, patchChars: _chars, ...file }) => file);
      metadata.openchamberContentShell = { chars };
    }
    return { ...part, state: { ...part.state, metadata } };
  }) };
}
