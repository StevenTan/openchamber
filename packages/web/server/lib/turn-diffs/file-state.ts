import fs from 'node:fs/promises';
import type { FileNode } from '@openchamber/sdk/agent-backends';
import { isMissingFileError } from '../share-pages/file-errors.js';

export async function readFileState(file: string) {
  try {
    const info = await fs.lstat(file);
    const node: FileNode = info.isSymbolicLink()
      ? { kind: 'symlink', target: await fs.readlink(file) }
      : { kind: 'file', mode: info.mode & 0o7777 };
    return { node, identity: `${info.dev}:${info.ino}`, path: node.kind === 'symlink' ? file : await fs.realpath(file) };
  } catch (error) { if (isMissingFileError(error)) return undefined; throw error; }
}
