import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { SqliteConnection } from '../message-search/sqlite.js';

export function createPatchDrafts(directory: string, index: SqliteConnection) {
  const root = path.join(fs.realpathSync(directory), 'patch-drafts');
  index.exec(`CREATE TABLE IF NOT EXISTS patch_drafts (
    file TEXT PRIMARY KEY, session_id TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1
  )`);

  function create(session: string, text: string) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(root).isSymbolicLink()) throw new Error('Invalid patch draft directory');
    const file = path.join(root, randomUUID() + '.patch');
    fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
    try { index.run('INSERT INTO patch_drafts(file, session_id) VALUES (?, ?)', [file, session]); }
    catch (error) { fs.unlinkSync(file); throw error; }
    return file;
  }

  function check(session: string, file: string) {
    if (path.dirname(file) !== root || !index.get('SELECT 1 FROM patch_drafts WHERE session_id = ? AND file = ? AND active = 1', [session, file])) {
      throw new Error('Patch draft unavailable in this session.');
    }
  }

  function read(session: string, file: string) {
    check(session, file);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || fs.lstatSync(root).isSymbolicLink()) throw new Error('Invalid patch draft file.');
    return fs.readFileSync(file, 'utf8');
  }

  function verify(session: string, file: string, expected: string) {
    if (read(session, file) !== expected) throw new Error('Patch draft changed during approval. Review the draft before retrying.');
  }

  function discard(file: string) {
    if (path.dirname(file) !== root || fs.lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Invalid patch draft directory');
    fs.rmSync(file, { force: true });
    index.run('DELETE FROM patch_drafts WHERE file = ?', [file]);
  }

  return {
    root, create, check, read, discard,
    release(session: string, file: string) {
      index.run('UPDATE patch_drafts SET active = 1 WHERE session_id = ? AND file = ?', [session, file]);
    },
    update(session: string, file: string, before: string, after: string) {
      verify(session, file, before);
      const temp = path.join(root, randomUUID() + '.tmp');
      fs.writeFileSync(temp, after, { flag: 'wx', mode: 0o600 });
      try { fs.renameSync(temp, file); }
      catch (error) { fs.unlinkSync(temp); throw error; }
    },
    claim(session: string, file: string, text: string) {
      verify(session, file, text);
      if (!index.get('UPDATE patch_drafts SET active = 0 WHERE session_id = ? AND file = ? AND active = 1 RETURNING file', [session, file])) {
        throw new Error('Patch draft unavailable in this session.');
      }
    },
    rename(from: string, to: string) {
      index.run('UPDATE patch_drafts SET session_id = ? WHERE session_id = ?', [to, from]);
    },
    remove(session: string) {
      for (const row of index.all('SELECT file FROM patch_drafts WHERE session_id = ?', [session])) discard(String(row.file));
    },
  };
}
