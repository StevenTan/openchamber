import { createAntigravityHistoryFixture } from './antigravity-storage.fixture.js';
import { createConversationRuntime } from './conversation-runtime.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAntigravityStorage, type StoredConversation } from './antigravity-storage.js';
import { createAntigravityBackend } from './antigravity.js';
import type { LegacyAcpTurn as AcpTurn } from '@openchamber/sdk/agent-backends';
import { createConversationStorage } from './conversation-storage.js';
import { DatabaseSync } from 'node:sqlite';
import { antigravityEvents } from './antigravity-events.js';
import type { AcpConversationEvent } from '@openchamber/sdk/agent-backends';
import { fileURLToPath } from 'node:url';
import { acpMessages } from '@openchamber/sdk/conversations/antigravity';

test('stored steering activity is projected in admission order across reopen and pagination', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'antigravity-steering-history-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const storage = createConversationStorage(directory);
  const history = createAntigravityHistoryFixture(storage);
  const session: StoredConversation = { id: 'ses_ag_steer', nativeID: 'native', directory, title: 'Steering', created: 1, updated: 4, draft: false, config: [], forms: [], turns: [] };
  const turn: AcpTurn = { id: 'user', assistantID: 'assistant', modelID: 'model', text: 'Files', created: 1, completed: 4, files: [],
    updates: [{ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Before' } }, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'After' } }],
    followups: [{ id: 'steer', text: 'Browser too', files: [], created: 2, updateIndex: 1, toolCallCount: 0 }] };
  history.save(session, turn);
  const expected = JSON.parse(JSON.stringify(acpMessages(session, turn)));
  storage.session(session.id, db => {
    db.run('DELETE FROM messages');
    storage.saveMessages([expected[0], expected[2], acpMessages(session, { ...turn, followups: [] })[1]], 1);
    db.run('UPDATE turns SET summary = ?, data = ?', [JSON.stringify({ ...turn, text: '', files: [], updates: [], followups: [] }), JSON.stringify(turn)]);
    db.exec('PRAGMA user_version = 0');
  });
  storage.close();
  const reopened = createConversationStorage(directory);
  t.after(() => reopened.close());
  const restored = createAntigravityStorage(reopened);
  assert.equal(restored.summaries(session.id)[0]?.inputs[1]?.id, 'steer');
  assert.deepEqual(restored.messages(session.id, { order: 'asc' }).items, expected);
  const first = restored.messages(session.id, { order: 'asc', limit: 2 });
  const next = restored.messages(session.id, { cursor: first.cursor.next, limit: 2 });
  assert.deepEqual([...first.items, ...next.items], expected);
  assert.deepEqual(restored.message(session.id, 'steer_assistant'), expected[3]);
  assert.equal('text' in (restored.summaries(session.id)[0] ?? {}), false);
});

test('disk history pages preserve messages while startup retains only model summaries', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'antigravity-storage-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const folder = path.join(directory, 'agent-backends', 'antigravity');
  await fs.mkdir(folder, { recursive: true });
  const initial = createConversationStorage(directory);
  const store = createAntigravityHistoryFixture(initial);
  const session: StoredConversation = { id: 'ses_ag_stored', nativeID: 'native-stored', directory, title: 'Stored', created: 1, updated: 2, draft: false, config: [], forms: [], turns: [] };
  const payload = 'large output '.repeat(1024);
  for (let index = 0; index < 150; index++) {
    const turn: AcpTurn = { id: `prompt_${index}`, assistantID: `reply_${index}`, modelID: `model_${index % 2}`, text: `Prompt ${index}`, created: index, completed: index + 1, files: [], followups: [], updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${index}: ${payload}` } }] };
    turn.context = { used: 30, limit: 64 };
    turn.tokens = { input: 5, output: 4, reasoning: 2, cache: { write: 2, read: 23 } };
    store.save(session, turn);
  }
  initial.index.run("UPDATE sessions SET data = json_set(data, '$.tokens', json(?)) WHERE id = ?",
    [JSON.stringify({ input: 750, output: 600, reasoning: 300, cache: { read: 3450, write: 300 } }), session.id]);
  initial.close();
  const storage = createConversationStorage(directory);
  const owners: string[] = [];
  const backend = createAntigravityBackend({ runtime: createConversationRuntime(storage), storage, dataDir: directory, turnDiffs: { begin: async () => {}, finish: async () => {}, remove: async () => {} }, environment: () => process.env, mcpServers: () => [], reassignSession: () => {}, initializeSession: async () => {}, readInstructions: async () => [], publish: () => {}, publishForm: () => {}, registerSession: id => owners.push(id) });
  t.after(async () => { await backend.close(); storage.close(); });
  await backend.ready;
  assert.deepEqual(owners, [session.id]);
  const resident = await backend.get(session.id);
  assert.deepEqual(resident.tokens, { input: 750, output: 300, reasoning: 300, cache: { read: 3450, write: 300 } });
  assert.equal(resident.turns.length, 1);
  assert.ok(resident.turns.every(turn => !('text' in turn) && !('updates' in turn)));
  assert.equal((await backend.messages(session.id, {})).items.length, 100);
  for (const order of ['asc', 'desc'] as const) {
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await backend.messages(session.id, { limit: 17, order, cursor });
      assert.ok(page.items.length <= 17);
      ids.push(...page.items.map(message => message.info.id));
      cursor = page.cursor.next;
    } while (cursor);
    const expected = Array.from({ length: 150 }, (_, index) => [`prompt_${index}`, `reply_${index}`]).flat();
    assert.deepEqual(ids, order === 'asc' ? expected : expected.toReversed());
  }
  assert.equal((await backend.message(session.id, 'reply_149'))?.parts[0]?.type, 'text');
  const trimmed = Buffer.from(JSON.stringify({ id: 'prompt_100', order: 'desc', direction: 'next' })).toString('base64url');
  assert.equal((await backend.messages(session.id, { limit: 1, cursor: trimmed })).items[0]?.info.id, 'reply_99');
  const latest = (await backend.messages(session.id, { limit: 1 })).items[0];
  assert.equal(latest?.info.role, 'assistant');
  assert.deepEqual(latest?.info.role === 'assistant' && latest.info.context, { used: 30, limit: 64 });
  const exact = await backend.message(session.id, 'reply_149');
  assert.deepEqual(exact?.info.role === 'assistant' && exact.info.tokens, { input: 5, output: 4, reasoning: 2, cache: { write: 2, read: 23 } });
  assert.ok(exact?.parts.some(part => part.type === 'text' && part.text === `149: ${payload}`));
  await backend.rename(session.id, 'Renamed');
  await backend.archive.setArchived(session.id, true);
  await backend.close();
  const reopenedStorage = createConversationStorage(directory);
  const reopened = createAntigravityStorage(reopenedStorage);
  t.after(() => reopenedStorage.close());
  assert.equal(reopened.sessions()[0]?.title, 'Renamed');
  assert.deepEqual(reopened.sessions()[0]?.tokens, resident.tokens);
  assert.ok(reopened.sessions()[0]?.archived);
  assert.equal(reopened.messages(session.id, { limit: 1 }).items[0]?.info.id, 'reply_149');
  reopened.remove(session.id);
  assert.deepEqual(reopened.sessions(), []);
  assert.equal(reopened.message(session.id, 'reply_149'), undefined);
  assert.equal(reopened.turn(session.id, 'prompt_149'), undefined);
});

test('staged history edits survive restart and commit native and display history without changing files', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'antigravity-rewind-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const storage = createConversationStorage(directory);
  const history = createAntigravityHistoryFixture(storage);
  const session: StoredConversation = { id: 'ses_ag_rewind', nativeID: 'native-rewind', directory, title: 'Rewind', created: 1, updated: 2, draft: false, config: [], forms: [], turns: [] };
  const context = [
    { id: 'quote_1', text: 'Quoted selection', metadata: { openchamberContext: { kind: 'chat-quote', quote: 'Quoted selection', text: '' } } },
    { id: 'terminal_1', text: 'Selected output', metadata: { openchamberContext: { kind: 'terminal', terminalId: 'terminal', terminalLabel: 'Terminal', startLine: 1, endLine: 1, output: 'Selected output' } } },
  ];
  for (let index = 0; index < 3; index++) history.save(session, {
    id: `user_${index}`, assistantID: `assistant_${index}`, modelID: 'model', text: `Prompt ${index}`, files: [],
    created: index, completed: index + 1, updates: [], followups: [],
    inputContext: index === 1 ? context : [],
  });
  const nativeFile = path.join(directory, 'agent-backends', 'antigravity', 'profile', 'antigravity-acp', 'conversations', `${session.nativeID}.db`);
  await fs.mkdir(path.dirname(nativeFile), { recursive: true });
  const native = new DatabaseSync(nativeFile);
  t.after(() => native.close());
  native.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
  for (let index = 0; index < 3; index++) {
    const metadata = Uint8Array.from([162, 1, 2, 24, index]);
    native.prepare('INSERT INTO steps VALUES (?, 14, ?)').run(index * 2, metadata);
    native.prepare('INSERT INTO steps VALUES (?, 15, ?)').run(index * 2 + 1, metadata);
    native.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(index, new Uint8Array());
    native.prepare('INSERT INTO executor_metadata VALUES (?, ?)').run(index, metadata);
  }
  const file = path.join(directory, 'edited.txt');
  const log = storage.outputs.allocate(session.id, 'assistant_1', 'reverted-command');
  await fs.writeFile(log, 'command output');
  await fs.writeFile(file, 'Current workspace content');
  const events: AcpConversationEvent[] = [];
  const make = () => createAntigravityBackend({ runtime: createConversationRuntime(storage), storage, dataDir: directory, turnDiffs: { begin: async () => {}, finish: async () => {}, remove: async () => {} }, environment: () => process.env, mcpServers: () => [], reassignSession: () => {}, initializeSession: async () => {}, readInstructions: async () => [], publish: event => events.push(event), publishForm: () => {} });
  const backend = make();
  assert.deepEqual(await backend.stageRevert(session.id, 'user_1'), { messageID: 'user_1' });
  assert.equal((await backend.messages(session.id, {})).items.length, 8);
  assert.equal(native.prepare('SELECT COUNT(*) AS count FROM steps').get()?.count, 6);
  await backend.clearRevert(session.id);
  assert.equal((await backend.get(session.id)).revert, undefined);
  assert.deepEqual(await backend.stageRevert(session.id, 'quote_1'), { messageID: 'quote_1' });
  await backend.clearRevert(session.id);
  await assert.rejects(backend.stageRevert(session.id, 'assistant_1'), /Rewind requires/);
  await backend.stageRevert(session.id, 'terminal_1');
  await backend.close();
  const reopened = make();
  t.after(async () => { await reopened.close(); storage.close(); });
  assert.deepEqual((await reopened.get(session.id)).revert, { messageID: 'terminal_1' });
  native.exec('BEGIN IMMEDIATE');
  await assert.rejects(reopened.commitRevert(session.id), { errcode: 5 });
  assert.equal(await fs.readFile(log, 'utf8'), 'command output');
  assert.equal((await reopened.messages(session.id, {})).items.length, 8);
  assert.equal(native.prepare('SELECT COUNT(*) AS count FROM steps').get()?.count, 6);
  assert.deepEqual((await reopened.get(session.id)).revert, { messageID: 'terminal_1' });
  const commitError = reopened.commitRevert(session.id).then(() => undefined, error => error);
  await new Promise<void>(resolve => setImmediate(resolve));
  native.exec('ROLLBACK');
  assert.equal(await commitError, undefined);
  await assert.rejects(fs.stat(log), { code: 'ENOENT' });
  assert.deepEqual((await reopened.messages(session.id, { order: 'asc' })).items.map(item => item.info.id), ['user_0', 'assistant_0']);
  assert.equal((await reopened.get(session.id)).nativeID, session.nativeID);
  assert.equal((await reopened.get(session.id)).revert, undefined);
  assert.deepEqual(native.prepare('SELECT idx FROM steps ORDER BY idx').all().map(row => row.idx), [0, 1]);
  assert.deepEqual(native.prepare('SELECT idx FROM gen_metadata').all().map(row => row.idx), [0]);
  assert.deepEqual(native.prepare('SELECT idx FROM executor_metadata').all().map(row => row.idx), [0]);
  assert.equal(await fs.readFile(file, 'utf8'), 'Current workspace content');
  const committed = events.find(event => event.type === 'reverted');
  assert.ok(committed?.type === 'reverted');
  assert.equal(committed.messageID, 'quote_1');
  assert.equal(antigravityEvents(committed)[0]?.type, 'session.revert.committed');
  await reopened.stageRevert(session.id, 'user_0');
  const executable = path.join(directory, 'agy');
  const fixture = fileURLToPath(new URL('./antigravity.fixture.mjs', import.meta.url));
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  await fs.writeFile(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`, { mode: 0o700 });
  await reopened.configure({ binary: executable });
  await reopened.send(session.id, { id: 'replacement', text: 'Edited prompt', files: [], context: [] });
  await reopened.wait(session.id, AbortSignal.timeout(5000));
  assert.deepEqual((await reopened.messages(session.id, { order: 'asc' })).items.map(item => item.info.id), ['replacement', (await reopened.turn(session.id, 'replacement'))?.inputs[0]?.assistantID]);
  assert.equal((await reopened.get(session.id)).revert, undefined);
  assert.equal(native.prepare('SELECT COUNT(*) AS count FROM steps').get()?.count, 0);
});
