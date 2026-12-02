import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MessageRecord } from '@openchamber/sdk/conversations/http';
import { createConversationStorage } from './conversation-storage.js';
import { createAntigravityStorage, type StoredConversation } from './antigravity-storage.js';
import type { Session } from '@openchamber/sdk/conversations/model';
import { createConversationRuntime } from './conversation-runtime.js';

test('conversation databases isolate history and diffs while only five remain open', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'conversation-storage-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  let storage = createConversationStorage(directory);
  t.after(() => storage.close());
  const sessions = path.join(directory, 'conversations', 'sessions');
  const records: MessageRecord[] = Array.from({ length: 8 }, (_, index) => ({
    info: { id: 'message', sessionID: `session-${index}`, role: 'user', time: { created: index } },
    parts: [{ id: 'text', sessionID: `session-${index}`, messageID: 'message', type: 'text', text: `Text ${index}` }],
  }));
  storage.saveMessages(records);
  assert.equal((await fs.readdir(sessions)).filter(name => name.endsWith('.sqlite')).length, 8);
  assert.deepEqual((await fs.readdir(sessions)).filter(name => name.endsWith('-wal')), Array.from({ length: 5 }, (_, index) => `session-${index + 3}.sqlite-wal`));
  assert.deepEqual(storage.message('session-0', 'message'), records[0]);
  assert.deepEqual((await fs.readdir(sessions)).filter(name => name.endsWith('-wal')), [0, 4, 5, 6, 7].map(index => `session-${index}.sqlite-wal`));
  const diff = { version: 1 as const, sessionID: 'session-0', turnID: 'turn', revision: 1, files: [{ file: 'code.txt', status: 'modified' as const, patch: '-before\n+after', additions: 1, deletions: 1 }] };
  storage.saveDiff(diff);
  const session: StoredConversation = { id: 'session-0', nativeID: 'native', directory, title: 'Saved', created: 1, updated: 2, draft: false, config: [], forms: [], turns: [] };
  createAntigravityStorage(storage).save(session);
  assert.deepEqual(storage.index.all("SELECT name FROM sqlite_master WHERE type = 'table'").map(row => row.name), ['sessions', 'conversations']);
  storage.close();
  storage = createConversationStorage(directory);
  assert.deepEqual(storage.message('session-0', 'message'), records[0]);
  assert.deepEqual(storage.diff('session-0', 'turn'), diff);
  storage.clearMessages('session-0');
  assert.deepEqual(storage.diff('session-0', 'turn'), diff);
  storage.remove('session-0');
  assert.deepEqual(createAntigravityStorage(storage).sessions(), []);
  assert.equal(storage.message('session-0', 'message'), undefined);
  assert.equal(storage.diff('session-0', 'turn'), undefined);
  assert.deepEqual(storage.messages('session-0', {}), { items: [], cursor: {} });
  assert.ok(!(await fs.readdir(sessions)).some(name => name.startsWith('session-0.')));
  assert.deepEqual(storage.message('session-1', 'message'), records[1]);
});

test('backend history and recorded JSON patches migrate into conversation databases', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'conversation-storage-import-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const session: StoredConversation = { id: 'native-session', nativeID: 'native', directory, title: 'Saved', created: 1, updated: 2, draft: false, config: [], forms: [], turns: [] };
  const turn = { id: 'turn', assistantID: 'reply', modelID: 'model', text: 'Prompt', created: 1, completed: 2, files: [], updates: [], followups: [], toolCalls: [] };
  const records: MessageRecord[] = ['opencode-session', session.id].map(sessionID => ({ info: { id: 'message', sessionID, role: 'user', time: { created: 1 } }, parts: [] }));
  for (const record of records) {
    const backend = record.info.sessionID === session.id ? 'antigravity' : 'opencode';
    const root = path.join(directory, 'agent-backends', backend);
    await fs.mkdir(root, { recursive: true });
    const legacy = new DatabaseSync(path.join(root, 'history.sqlite'));
    legacy.exec('CREATE TABLE messages (session_id TEXT, id TEXT, turn_sequence INTEGER, ordinal INTEGER, data TEXT, PRIMARY KEY(session_id, id))');
    legacy.prepare('INSERT INTO messages VALUES (?, ?, 1, 0, ?)').run(record.info.sessionID, 'message', JSON.stringify(record));
    if (backend === 'antigravity') {
      legacy.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, data TEXT); CREATE TABLE turns (sequence INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, id TEXT, model_id TEXT, summary TEXT, data TEXT, UNIQUE(session_id, id))');
      legacy.prepare('INSERT INTO sessions VALUES (?, ?)').run(session.id, JSON.stringify(session));
      legacy.prepare('INSERT INTO turns VALUES (1, ?, ?, ?, ?, ?)').run(session.id, turn.id, turn.modelID, JSON.stringify({ ...turn, text: '' }), JSON.stringify(turn));
    }
    legacy.close();
  }
  const root = path.join(directory, 'turn-diffs', session.id);
  await fs.mkdir(root, { recursive: true });
  const diff = { version: 1, sessionID: session.id, turnID: turn.id, revision: 1, files: [{ file: 'code.txt', status: 'modified', patch: '-before\n+after', additions: 1, deletions: 1 }] };
  await fs.writeFile(path.join(root, 'turn.json'), JSON.stringify(diff));
  let storage = createConversationStorage(directory);
  t.after(() => storage.close());
  for (const record of records) assert.deepEqual(storage.message(record.info.sessionID, 'message'), record);
  assert.deepEqual(createAntigravityStorage(storage).sessions(), [session]);
  assert.deepEqual(createAntigravityStorage(storage).turn(session.id, turn.id), turn);
  assert.deepEqual(storage.diff(session.id, turn.id), diff);
  for (const backend of ['opencode', 'antigravity']) await assert.rejects(fs.stat(path.join(directory, 'agent-backends', backend, 'history.sqlite')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(root, 'turn.json')), { code: 'ENOENT' });
  storage.close();
  storage = createConversationStorage(directory);
  assert.deepEqual(storage.diff(session.id, turn.id), diff);
  assert.deepEqual(createAntigravityStorage(storage).turn(session.id, turn.id), turn);
});

test('the shared index persists owned metadata, native identities and filtered session pages', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'conversation-index-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  let storage = createConversationStorage(directory);
  t.after(() => storage.close());
  const info: Session = { id: 'standard', backendID: 'opencode', projectID: 'project', directory, title: 'Standard', cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: 1, updated: 1 } };
  storage.catalog.save(info, 'opencode');
  storage.catalog.save({ ...info, id: 'native', backendID: 'antigravity', time: { created: 2, updated: 2 } }, 'antigravity', 'native-id');
  storage.catalog.save({ ...info, id: 'draft' }, 'antigravity', 'draft-id', true);
  storage.catalog.save({ ...info, id: 'hidden', metadata: { hidden: true } }, 'opencode');
  storage.catalog.change(info.id, info, { title: 'Host title', archived: 20, metadata: { pinned: true } });
  storage.catalog.save({ ...info, title: 'Generated title', metadata: {}, time: { created: 1, updated: 3 } }, 'opencode');
  storage.close();
  storage = createConversationStorage(directory);
  assert.equal(storage.catalog.get(info.id)?.title, 'Host title');
  assert.deepEqual(storage.catalog.get(info.id)?.metadata, { pinned: true });
  assert.equal(storage.catalog.get(info.id)?.time.archived, 20);
  assert.equal(storage.index.get('SELECT native_id FROM conversations WHERE id = ?', ['native'])?.native_id, 'native-id');
  assert.deepEqual(storage.catalog.list({ search: 'HOST', archived: true }).sessions.map(session => session.id), [info.id]);
  assert.deepEqual(storage.catalog.list({ archived: false }).sessions.map(session => session.id), ['native']);
  assert.deepEqual(storage.catalog.list({ directory: '/elsewhere' }).sessions, []);
  for (const order of ['asc', 'desc'] as const) {
    const first = storage.catalog.list({ limit: 1, order });
    const next = storage.catalog.list({ limit: 1, cursor: first.cursor.next });
    assert.deepEqual([...first.sessions, ...next.sessions].map(session => session.id), order === 'asc' ? ['native', info.id] : [info.id, 'native']);
    assert.deepEqual(next.cursor, {});
  }
  storage.rename('native', 'adopted');
  assert.equal(storage.catalog.get('native'), undefined);
  assert.equal(storage.catalog.get('adopted')?.id, 'adopted');
  assert.equal(storage.index.get('SELECT native_id FROM conversations WHERE id = ?', ['adopted'])?.native_id, 'native-id');
  storage.remove('adopted');
  assert.equal(storage.catalog.get('adopted'), undefined);
});

test('large file patches share compressed content and load only for an exact message read', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'conversation-patches-'));
  let storage = createConversationStorage(directory);
  t.after(async () => { storage.close(); await fs.rm(directory, { recursive: true }); });
  const body = '@@ -1 +0,0 @@\n-' + 'x'.repeat(128 * 1024) + '\n';
  const patch = '--- a/file\n+++ /dev/null\n' + body;
  const record: MessageRecord = { info: { id: 'message', sessionID: 'session', role: 'assistant', agent: 'test', providerID: 'test', modelID: 'test', time: { created: 1 } },
    parts: [{ id: 'tool', sessionID: 'session', messageID: 'message', callID: 'call', type: 'tool', tool: 'file_patch', state: { status: 'completed', input: {}, output: 'Deleted file', time: { start: 1, end: 2 }, metadata: { openchamberActivityID: 'call', files: [{ file: 'file', status: 'deleted', patch }] } } }] };
  storage.saveMessages([record]);
  storage.saveDiff({ version: 1, sessionID: 'session', turnID: 'turn', files: [{ file: 'file', status: 'deleted', patch: 'diff --git a/file b/file\n--- a/file\n+++ /dev/null\n' + body }] });
  assert.equal(storage.session('session', db => db.get('SELECT COUNT(*) AS count FROM patch_contents')?.count), 1);
  const preview = storage.messages('session', {}).items[0]?.parts[0];
  assert.ok(preview?.type === 'tool' && preview.state.status === 'completed');
  assert.deepEqual(preview.state.metadata?.openchamberContentShell, { chars: patch.length });
  assert.ok(JSON.stringify(preview).length < 1000);
  assert.deepEqual(storage.message('session', 'message'), record);
  storage.close();
  storage = createConversationStorage(directory);
  storage.copy('session', 'copy');
  storage.remove('session');
  assert.equal(storage.diff('copy', 'turn')?.files?.[0]?.patch?.endsWith(body), true);
  assert.deepEqual(storage.message('copy', 'message')?.parts, record.parts);
});

test('text increments persist without rewriting message or sibling tool content and survive reopen', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'conversation-increments-'));
  let storage = createConversationStorage(directory);
  t.after(async () => { storage.close(); await fs.rm(directory, { recursive: true }); });
  const record: MessageRecord = { info: { id: 'message', sessionID: 'session', role: 'user', time: { created: 1 } }, parts: [{ id: 'text', messageID: 'message', sessionID: 'session', type: 'text', text: '' }] };
  storage.saveMessages([record]);
  const runtime = createConversationRuntime(storage);
  for (let i = 0; i < 100; i++) runtime.publish([{ type: 'message.part.delta', properties: { sessionID: 'session', messageID: 'message', partID: 'text', field: 'text', delta: 'x'.repeat(1024) } }], directory);
  storage.session('session', db => {
    assert.ok(Number(db.get('SELECT length(data) AS bytes FROM messages')?.bytes) < 200);
    assert.equal(db.get("SELECT json_extract(data, '$.text') AS text FROM message_parts")?.text, '');
    assert.deepEqual({ ...db.get('SELECT COUNT(*) AS count, SUM(length(delta)) AS bytes FROM message_deltas') }, { count: 100, bytes: 102400 });
  });
  storage.close();
  storage = createConversationStorage(directory);
  assert.deepEqual(storage.message('session', 'message')?.parts, [{ ...record.parts[0], text: 'x'.repeat(102400) }]);
  storage.savePart(record.info, { id: 'text', messageID: 'message', sessionID: 'session', type: 'text', text: 'Authoritative text' });
  assert.equal(storage.session('session', db => db.get('SELECT COUNT(*) AS count FROM message_deltas')?.count), 0);
  assert.deepEqual(storage.message('session', 'message')?.parts, [{ ...record.parts[0], text: 'Authoritative text' }]);
});
