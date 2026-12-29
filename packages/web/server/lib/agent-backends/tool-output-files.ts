import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isString } from '../shared/object-guards.js';
import type { FilePart, Part, ToolPart } from '@openchamber/sdk/conversations/model';
import type { SqliteConnection } from '../message-search/sqlite.js';

export function createToolOutputFiles(directory: string, index: SqliteConnection) {
  const root = path.resolve(directory, 'tool-archives');
  index.exec(`CREATE TABLE IF NOT EXISTS tool_outputs (
    session_id TEXT NOT NULL, message_id TEXT NOT NULL, file TEXT NOT NULL, slot TEXT,
    PRIMARY KEY(session_id, message_id, file)
  );
  CREATE INDEX IF NOT EXISTS tool_output_file ON tool_outputs(file);
  CREATE TABLE IF NOT EXISTS archive_sequence (id INTEGER PRIMARY KEY CHECK(id = 1), value INTEGER NOT NULL);
  INSERT OR IGNORE INTO archive_sequence VALUES (1, 0)`);
  if (!index.get("SELECT 1 FROM pragma_table_info('tool_outputs') WHERE name = 'slot'")) {
    index.exec('ALTER TABLE tool_outputs ADD COLUMN slot TEXT');
  }
  index.exec('CREATE INDEX IF NOT EXISTS archive_slot ON tool_outputs(session_id, message_id, slot)');

  function nextStem() {
    const id = z.number().parse(index.get('UPDATE archive_sequence SET value = value + 1 RETURNING value')?.value);
    const folder = path.join(root, String(Math.floor(id / 1000)));
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    return path.join(folder, String(id % 1000));
  }
  const lookup = (session: string, message: string, slot: string) => z.string().optional().parse(
    index.get('SELECT file FROM tool_outputs WHERE session_id = ? AND message_id = ? AND slot = ?', [session, message, slot])?.file);
  const register = (session: string, message: string, slot: string, file: string) =>
    index.run('INSERT INTO tool_outputs(session_id,message_id,slot,file) VALUES (?,?,?,?)', [session, message, slot, file]);

  function save(session: string, message: string, slot: string, extension: string, content: () => string | Buffer, stem?: string) {
    const existing = lookup(session, message, slot);
    if (existing) return existing;
    try {
      const file = (stem ?? nextStem()) + extension;
      fs.writeFileSync(file, content(), { flag: 'wx', mode: 0o600 });
      try { register(session, message, slot, file); }
      catch (error) { fs.rmSync(file, { force: true }); throw error; }
      return file;
    } catch {
      console.warn('[agent-tool] Could not archive a conversation file');
      return undefined;
    }
  }

  function image(session: string, message: string, url: string, readOnly = false) {
    const match = /^data:image\/([a-z0-9.+-]+);base64,(.+)$/is.exec(url);
    if (!match?.[1] || !match[2]) return undefined;
    const data = match[2];
    const mime = match[1].toLowerCase();
    const extension = mime === 'jpeg' ? 'jpg' : mime === 'svg+xml' ? 'svg' : mime;
    const key = 'image:' + createHash('sha256').update(url).digest('hex');
    if (readOnly) return lookup(session, message, key);
    return save(session, message, key, '.' + extension, () => Buffer.from(data, 'base64'));
  }

  function attachment(session: string, message: string, part: FilePart) {
    const { url, mime, filename } = part;
    if (mime.startsWith('image/')) return image(session, message, url);
    if (!url.startsWith('data:')) return;
    const comma = url.indexOf(',');
    if (comma < 0) return;
    const base64 = /;base64$/i.test(url.slice(0, comma));
    const extension = filename?.match(/\.[a-z0-9]{1,16}$/i)?.[0] ?? '.bin';
    const key = 'attachment:' + createHash('sha256').update(url).digest('hex');
    return save(session, message, key, extension, () => {
      const data = url.slice(comma + 1);
      return base64 ? Buffer.from(data, 'base64') : decodeURIComponent(data);
    });
  }

  function archive(part: Part) {
    const { sessionID: session, messageID: message } = part;
    if (part.type === 'file') {
      attachment(session, message, part);
      return;
    }
    if (part.type !== 'tool' || (part.state.status !== 'completed' && part.state.status !== 'error')) return;
    const state = part.state;
    if (isString(state.metadata?.codeModeParent)) return;
    const activity = state.metadata?.openchamberActivityID;
    const key = isString(activity) ? activity : 'native:' + part.callID;
    const output = z.object({ output_file: z.string() }).safeParse(state.metadata?.toolOutput);
    let outputFile = output.success ? output.data.output_file : undefined;
    const ownOutput = lookup(session, message, 'out:' + key);
    const inputFile = save(session, message, 'in:' + key, '.input.json', () => JSON.stringify(state.input),
      ownOutput?.slice(0, -'.output.txt'.length));
    if (!outputFile && !ownOutput) {
      outputFile = save(session, message, 'recorded:' + key, '.output.txt',
        () => state.status === 'completed' ? state.output : [state.output, state.error].filter(Boolean).join('\n'),
        inputFile?.slice(0, -'.input.json'.length));
    }
    const images = state.status === 'completed' ? (state.attachments ?? []).flatMap(file => {
      const saved = image(session, message, file.url);
      return saved ? [saved] : [];
    }) : [];
    return { inputFile, outputFile, images, recordedOnly: Boolean(activity && !output.success) };
  }

  return {
    root, attachment, archive,
    checkSummary(sessionID: string, summary: string) {
      if (!/\d\.(?:input\.json|output\.txt)\b/.test(summary)) return summary;
      const byName = new Map<string, string[]>();
      for (const row of index.iterate('SELECT DISTINCT file FROM tool_outputs WHERE session_id = ? ORDER BY file', [sessionID])) {
        const file = z.string().parse(row.file);
        const relative = path.relative(root, file).split(path.sep).join('/');
        if (!/^\d+\/\d+\.(?:input\.json|output\.txt)$/.test(relative)) continue;
        const name = path.basename(file);
        const list = byName.get(name) ?? [];
        list.push(relative);
        byName.set(name, list);
      }

      const notes = new Set<string>();
      const checked = summary.replace(/(?<![\w./\\-])(\d+(?:\/\d+)*)\.(input\.json|output\.txt)(?![\w/\\-]|\.\w)/g,
        (original: string, stem: string, suffix: string) => {
          const numbers = stem.split('/');
          const candidates = numbers.map(id => byName.get(id + '.' + suffix) ?? []);
          if (numbers.length === 2 && candidates[1]?.includes(original)) return original;
          // A leading number can be a shared directory or the first of several file IDs.
          const prefixed = numbers.slice(1).map(id => numbers[0] + '/' + id + '.' + suffix);
          const shared = prefixed.length > 0 && prefixed.every((file, i) => candidates[i + 1]?.includes(file));
          if (shared && !candidates[0]?.length) return prefixed.join(', ');
          if (!shared && candidates.every(list => list.length === 1)) return candidates.flat().join(', ');
          const matches = candidates.flat();
          notes.add(original + (matches.length ? ' — ambiguous: ' + matches.join(', ') : ' — unverified'));
          return original;
        });
      return notes.size ? [checked, '', 'Check these archive references in session.messages before use:', ...notes].join('\n') : checked;
    },
    references(part: ToolPart) {
      const { sessionID, messageID, state } = part;
      if (state.status !== 'completed' && state.status !== 'error') return;
      if (isString(state.metadata?.codeModeParent)) return;
      const activity = state.metadata?.openchamberActivityID;
      const key = isString(activity) ? activity : 'native:' + part.callID;
      const file = (slot: string) => lookup(sessionID, messageID, slot + ':' + key);
      const outputFile = file('recorded');
      const images = state.status === 'completed' ? (state.attachments ?? []).flatMap(item =>
        image(sessionID, messageID, item.url, true) ?? []) : [];
      return { inputFile: file('in'), outputFile, images, recordedOnly: Boolean(activity && outputFile) };
    },
    fillNativeOutput(part: ToolPart, text: string) {
      const file = lookup(part.sessionID, part.messageID, 'recorded:native:' + part.callID);
      if (!file || !text) return;
      try {
        const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CREAT, 0o600);
        try {
          if (!fs.fstatSync(fd).size) fs.writeFileSync(fd, text);
        } finally { fs.closeSync(fd); }
      } catch {
        console.warn('[Antigravity] Could not fill the native tool output file');
      }
    },
    retain(from: string, to: string, messageID: string, file: string) {
      index.run(`INSERT OR IGNORE INTO tool_outputs(session_id,message_id,file)
        SELECT ?, ?, file FROM tool_outputs WHERE session_id = ? AND file = ? LIMIT 1`, [to, messageID, from, file]);
    },
    allocate(sessionID: string, messageID: string, activityID: string) {
      const file = nextStem() + '.output.txt';
      register(sessionID, messageID, 'out:' + activityID, file);
      return file;
    },
    fork(from: string, to: string, ids: ReadonlyMap<string, string>) {
      index.transaction(() => {
        for (const [source, target] of ids) {
          index.run(`INSERT OR IGNORE INTO tool_outputs(session_id,message_id,file,slot)
            SELECT ?, ?, file, slot FROM tool_outputs WHERE session_id = ? AND message_id = ?`, [to, target, from, source]);
        }
      });
    },
    rename(from: string, to: string) {
      index.run('UPDATE tool_outputs SET session_id = ? WHERE session_id = ?', [to, from]);
    },
    remove(id: string, messages?: string[]) {
      if (messages?.length === 0) return;
      const unused = index.transaction(() => {
        const rows = messages
          ? index.all('DELETE FROM tool_outputs WHERE session_id = ? AND message_id IN (SELECT value FROM json_each(?)) RETURNING file', [id, JSON.stringify(messages)])
          : index.all('DELETE FROM tool_outputs WHERE session_id = ? RETURNING file', [id]);
        return [...new Set(rows.map(row => z.string().parse(row.file)))].filter(file => !index.get('SELECT 1 FROM tool_outputs WHERE file = ?', [file]));
      }, 'immediate');
      const folders = new Set<string>();
      for (const file of unused) {
        fs.rmSync(file, { force: true });
        folders.add(path.dirname(file));
      }
      for (const folder of folders) if (fs.existsSync(folder) && !fs.readdirSync(folder).length) fs.rmdirSync(folder);
    },
  };
}
