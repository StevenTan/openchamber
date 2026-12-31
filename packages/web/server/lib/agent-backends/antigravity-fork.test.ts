import { createAntigravityHistoryFixture } from './antigravity-storage.fixture.js';
import { createConversationRuntime } from './conversation-runtime.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createAntigravityBackend } from './antigravity.js';
import type { StoredConversation } from './antigravity-storage.js';
import { createConversationStorage } from './conversation-storage.js';
import { antigravityEvents } from './antigravity-events.js';
import { copyAntigravityHistory, FORK_NOTICE } from './antigravity-fork.js';
import { createAntigravityConversations } from './antigravity-conversations.js';
import { createConversationInput, createConversationQueue } from './conversation-input.js';
import { conversationPrompt } from './prompt-schema.js';
import { createAntigravityAdapter } from './antigravity-adapter.js';
import { createConversationCatalog } from './conversation-catalog.js';
import express from 'express';
import { registerSessionFoldersRoutes } from '../session-folders/routes.js';

test('forked steering records retain the identities used by subsequent projection', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'antigravity-steering-fork-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const storage = createConversationStorage(directory);
  t.after(() => storage.close());
  const history = createAntigravityHistoryFixture(storage);
  const source: StoredConversation = { id: 'source', nativeID: 'native', directory, title: 'Source', created: 1, updated: 4, draft: false, config: [], forms: [], turns: [] };
  history.save(source, { id: 'user', assistantID: 'assistant', modelID: 'model', text: 'Files', created: 1, completed: 4, files: [],
    updates: [{ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Before' } }, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'After' } }],
    followups: [{ id: 'steer', text: 'Browser too', files: [], created: 2, updateIndex: 1, toolCallCount: 0 }] });
  const original = storage.message(source.id, 'assistant');
  assert.ok(original);
  storage.saveMessages([{ ...original, parts: [...original.parts, { id: 'failed_diff', messageID: 'assistant', sessionID: source.id, type: 'tool', tool: 'file_edit', callID: 'file_call', state: { status: 'error', input: {}, error: 'Capture failed', metadata: { openchamberTurnDiff: { error: 'Capture failed' } }, time: { start: 1, end: 2 } } }] }]);
  copyAntigravityHistory(storage, source.id, 'fork', '');
  const records = history.messages('fork', { order: 'asc' }).items;
  const [first, , steering, reply] = records;
  assert.ok(first && steering && reply);
  const turn = history.turn('fork', first.info.id);
  assert.ok(turn);
  assert.deepEqual(records.map(record => record.info.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(records[1]?.parts[0]?.type === 'reasoning' && records[1].parts[0].text, 'Before');
  const failed = records[1]?.parts.find(part => part.type === 'tool');
  assert.deepEqual(failed?.type === 'tool' && failed.state.status === 'error' && failed.state.metadata?.openchamberTurnDiff, { error: 'Capture failed' });
  assert.equal(reply.parts[0]?.type === 'text' && reply.parts[0].text, 'After');
  assert.equal(reply.info.id, `${steering.info.id}_assistant`);
  assert.equal(records.some(record => ['user', 'assistant', 'steer', 'steer_assistant'].includes(record.info.id)), false);
});

test('startup removes abandoned fork databases and skips copies still in progress', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'antigravity-recover-fork-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const native = path.join(directory, 'agent-backends', 'antigravity', 'profile', 'antigravity-acp', 'conversations');
  await fs.mkdir(native, { recursive: true });
  const initial = createConversationStorage(directory);
  const history = createAntigravityHistoryFixture(initial);
  for (const id of ['parent', 'partial', 'active']) {
    if (id !== 'parent') initial.catalog.beginFork(id, 'antigravity', directory, id);
    history.save({ id, nativeID: id, directory, title: id, created: 1, updated: 2, draft: false, config: [], forms: [], turns: [] });
    await fs.writeFile(path.join(native, id + '.db'), '');
  }
  initial.catalog.abandonFork('partial');
  initial.beginDiff('partial', 'turn', directory);
  initial.close();
  const sessions = path.join(directory, 'conversations', 'sessions');
  await fs.writeFile(path.join(sessions, 'partial.sqlite-wal'), '');
  await fs.writeFile(path.join(native, 'partial.db-shm'), '');
  const storage = createConversationStorage(directory);
  const registered: string[] = [];
  const backend = createAntigravityBackend({
    storage, runtime: createConversationRuntime(storage), dataDir: directory,
    turnDiffs: { begin: async () => {}, finish: async () => {}, remove: async () => {} },
    environment: () => process.env, configureMcp: async () => {}, readInstructions: async () => [],
    initializeSession: async () => {}, registerSession: id => registered.push(id), publish: () => {}, publishForm: () => {},
  });
  t.after(async () => { await backend.close(); storage.catalog.finishFork('active'); storage.close(); });
  await backend.ready;
  assert.deepEqual(registered, ['parent']);
  assert.deepEqual((await fs.readdir(native)).sort(), ['active.db', 'parent.db']);
  assert.equal((await fs.readdir(sessions)).some(file => file.startsWith('partial.')), false);
  assert.equal(storage.catalog.copyingFork('partial'), false);
  assert.equal(storage.catalog.copyingFork('active'), true);
});

test('native forks copy history and file diffs with independent identities and leave a running parent active', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'antigravity-fork-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const storage = createConversationStorage(directory);
  const history = createAntigravityHistoryFixture(storage);
  const source: StoredConversation = { id: 'ses_ag_parent', nativeID: randomUUID(), directory, title: 'Parent', created: 1, updated: 2, draft: false, config: [], metadata: { pinned: true }, forms: [], turns: [] };
  for (let index = 0; index < 2; index++) history.save(source, {
    id: `user_${index}`, assistantID: `assistant_${index}`, modelID: 'fixture', text: `Prompt ${index}`, files: [], created: index, completed: index + 1, followups: [],
    updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Answer ${index}` } }],
    fileDiff: { turnID: `user_${index}` },
    toolCalls: [{ id: `call_${index}`, callID: `mcp_${index}`, namespace: 'file', name: 'edit', input: {}, started: index, completed: index + 1, updateIndex: 0, result: { content: [{ type: 'text', text: 'Edited' }, { type: 'image', data: 'AA==', mimeType: 'image/png' }] } }],
  });
  storage.saveDiff({ version: 2, sessionID: source.id, turnID: 'user_0', entries: [{ entryID: 'edit', file: 'test.txt', status: 'modified', patch: '-before\n+after' }] });
  const nativeFolder = path.join(directory, 'agent-backends', 'antigravity', 'profile', 'antigravity-acp', 'conversations');
  await fs.mkdir(nativeFolder, { recursive: true });
  const native = new DatabaseSync(path.join(nativeFolder, `${source.nativeID}.db`));
  t.after(() => native.close());
  native.exec(`CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB);
    CREATE TABLE battle_mode_infos (idx INTEGER PRIMARY KEY, data BLOB);`);
  const trajectoryID = randomUUID();
  native.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(trajectoryID, source.nativeID);
  const step = (index: number) => {
    const metadata = Uint8Array.from([162, 1, 2, 24, index]);
    native.prepare('INSERT INTO steps VALUES (?, 14, ?, ?)').run(index * 2, metadata, Buffer.from(`${trajectoryID}:${source.nativeID}`));
    native.prepare('INSERT INTO steps VALUES (?, 15, ?, ?)').run(index * 2 + 1, metadata, Buffer.from('Answer'));
    native.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(index, new Uint8Array());
  };
  step(0); step(1);
  const inherited: Array<[string, string | undefined]> = [];
  const registered = new Set<string>();
  let failInitialization = false;
  const forks: string[] = [];
  const metadataAtPublication: Array<import('@openchamber/sdk/agent-backends').AcpConversation['metadata']> = [];
  let streamed = () => {};
  const runtime = createConversationRuntime(storage);
  const backend = createAntigravityBackend({ runtime, storage, dataDir: directory, turnDiffs: { begin: async () => {}, finish: async () => {}, remove: async () => {} },
    environment: () => process.env, configureMcp: async () => {}, readInstructions: async () => [],
    registerSession: id => { registered.add(id); },
    unregisterSession: id => { registered.delete(id); },
    initializeSession: async (id, _folder, parent) => {
      assert.ok(registered.has(id));
      if (failInitialization) throw new Error('Initialization failed');
      inherited.push([id, parent?.id]);
    },
    publish: event => {
      if (event.type === 'update' && event.update.sessionUpdate === 'agent_message_chunk') streamed();
      if (event.type === 'forked') { metadataAtPublication.push(event.session.metadata); forks.push(event.session.id); assert.deepEqual(antigravityEvents(event).map(item => item.type), ['session.created', 'session.forked']); }
    }, publishForm: () => {} });
  t.after(async () => { await backend.close(); storage.close(); });
  await backend.ready;
  const adapter = createAntigravityAdapter(backend);
  await fs.writeFile(path.join(directory, 'sessions-directories.json'), JSON.stringify({ version: 1, foldersMap: { [directory]: [{ id: 'models', name: 'Models', sessionIds: [source.id], createdAt: 1 }] }, collapsedFolderIds: [], updatedAt: 1 }));
  const folders = registerSessionFoldersRoutes(express(), { fsPromises: fs, path, openchamberDataDir: directory });
  const catalog = createConversationCatalog(storage.catalog, { opencode: { ...adapter, id: 'opencode' }, antigravity: adapter }, () => {}, folders.inheritFork);
  const api = catalog.adapters.antigravity.conversations({ directory });
  const databaseFiles = async () => Promise.all([nativeFolder, path.join(directory, 'conversations', 'sessions')].map(async folder =>
    (await fs.readdir(folder)).filter(name => /\.(db|sqlite)$/.test(name)).sort()));
  const originalFiles = await databaseFiles();
  await assert.rejects(api.fork(source.id, 'missing_boundary'), /History input not found/);
  failInitialization = true;
  await assert.rejects(api.fork(source.id), /Initialization failed/);
  failInitialization = false;
  assert.deepEqual([...registered], [source.id]);
  assert.deepEqual(await databaseFiles(), originalFiles);
  storage.memory.store({ key: 'checks', value: [1], description: 'test results' }, source.id);
  const named = await api.fork(source.id);
  assert.deepEqual(storage.memory.list(named.id), storage.memory.list(source.id));
  storage.memory.store({ key: 'checks', value: [2] }, source.id);
  assert.deepEqual(storage.memory.load({ key: 'checks' }, named.id), { value: [1], storeDescription: 'test results' });
  assert.equal(named.title, 'Parent (2)');
  assert.equal((await api.get(named.id)).title, 'Parent (2)');
  const fork = await backend.get(named.id);
  assert.notEqual(fork.nativeID, source.nativeID);
  assert.deepEqual(fork.metadata, source.metadata);
  assert.deepEqual(inherited, [[fork.id, source.id]]);
  const copied = (await backend.messages(fork.id, { order: 'asc' })).items;
  assert.equal(copied.length, 5);
  assert.deepEqual(fork.fork, { sessionID: source.id, boundary: { type: 'through', messageID: 'assistant_1' } });
  assert.equal(copied.at(-1)?.info.role, 'synthetic');
  assert.deepEqual(runtime.pendingContext(fork.id).map(item => item.text), [FORK_NOTICE]);
  assert.ok(copied.every(item => item.info.sessionID === fork.id && !['user_0', 'assistant_0', 'user_1', 'assistant_1'].includes(item.info.id)));
  const [user, assistant] = copied;
  assert.ok(user && assistant);
  const first = user.info.id;
  assert.equal(storage.diff(fork.id, first)?.entries[0]?.patch, '-before\n+after');
  assert.equal((await backend.turn(fork.id, first))?.inputs[0]?.assistantID, assistant.info.id);
  const tool = assistant.parts.find(part => part.type === 'tool');
  assert.deepEqual(tool?.state.status === 'completed' && tool.state.metadata?.openchamberTurnDiff, { turnID: first });
  assert.ok(copied.flatMap(item => item.parts).every(part => part.sessionID === fork.id));
  const copy = new DatabaseSync(path.join(nativeFolder, `${fork.nativeID}.db`));
  assert.equal(copy.prepare('SELECT cascade_id FROM trajectory_meta').get()?.cascade_id, fork.nativeID);
  assert.notEqual(copy.prepare('SELECT trajectory_id FROM trajectory_meta').get()?.trajectory_id, trajectoryID);
  const firstStep = copy.prepare('SELECT step_payload FROM steps WHERE idx = 0').get();
  assert.ok(firstStep?.step_payload instanceof Uint8Array);
  assert.ok(Buffer.from(firstStep.step_payload).includes(Buffer.from(fork.nativeID)));
  copy.close();
  const sideChat = { openchamber: { sideChat: { temporary: true, parentSessionID: source.id, boundary: null } } };
  const namedCut = await api.fork(source.id, 'user_1', sideChat);
  assert.equal(namedCut.title, 'Parent (3)');
  const cut = await backend.get(namedCut.id);
  assert.deepEqual(metadataAtPublication.at(-1), { ...source.metadata, ...sideChat });
  assert.equal((await backend.messages(cut.id, {})).items.length, 3);
  assert.deepEqual(cut.fork, { sessionID: source.id, boundary: { type: 'before', messageID: 'user_1' } });
  assert.deepEqual(storage.memory.list(cut.id), []);
  assert.match(runtime.pendingContext(cut.id)[0]?.text ?? '', /cache.*not copied/);
  assert.equal((await backend.messages(source.id, {})).items.length, 4);
  const executable = path.join(directory, 'agy');
  const fixture = fileURLToPath(new URL('./antigravity.fixture.mjs', import.meta.url));
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  await fs.writeFile(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`, { mode: 0o700 });
  await backend.configure({ binary: executable });
  const queue = createConversationQueue({ dataDir: directory, globalEventHub: { subscribeEvent: () => () => {}, subscribeStatus: () => () => {} }, buildOpenCodeUrl: route => `http://127.0.0.1:1${route}`, getOpenCodeAuthHeaders: () => ({}), input: () => input });
  const input = createConversationInput({ queue, runtime, api: () => createAntigravityConversations(backend, directory), publish: () => {} });
  t.after(async () => { queue.stop(); await queue.flush(); });
  const namedNested = await api.fork(fork.id);
  assert.equal(namedNested.title, 'Parent (4)');
  const nested = await backend.get(namedNested.id);
  const filed = JSON.parse(await fs.readFile(path.join(directory, 'sessions-directories.json'), 'utf8'));
  assert.deepEqual(filed.foldersMap[directory][0].sessionIds, [source.id, fork.id, cut.id, nested.id]);
  assert.deepEqual(nested.fork?.sessionID, fork.id);
  assert.equal(runtime.pendingContext(nested.id).length, 1);
  const reopened = createConversationStorage(directory);
  assert.deepEqual(createConversationRuntime(reopened).pendingContext(nested.id).map(item => item.text), [FORK_NOTICE]);
  assert.deepEqual(reopened.catalog.get(nested.id)?.fork, nested.fork);
  assert.equal(reopened.catalog.get(nested.id)?.title, 'Parent (4)');
  reopened.close();
  for (const text of ['First child input', 'Second child input']) {
    await input.deliver(nested.id, directory, { type: 'prompt', prompt: conversationPrompt.parse({ id: text.replaceAll(' ', '_'), text, files: [], context: [], agents: [], skills: [] }) });
    await backend.wait(nested.id, AbortSignal.timeout(10_000));
  }
  const promptRecords = (await fs.readFile(path.join(directory, 'agent-backends', 'antigravity', 'profile', 'prompts.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(promptRecords.map(record => record.prompt), [
    [{ type: 'text', text: FORK_NOTICE + '\n\n' }, { type: 'text', text: '[user 3]\nFirst child input' }],
    [{ type: 'text', text: '[user 4]\nSecond child input' }],
  ]);
  assert.equal(runtime.pendingContext(nested.id).length, 0);
  const nestedNative = new DatabaseSync(path.join(nativeFolder, `${nested.nativeID}.db`));
  for (const index of [2, 3]) {
    nestedNative.prepare('INSERT INTO steps VALUES (?, 14, ?, ?)').run(index * 2, Uint8Array.from([162, 1, 2, 24, index]), Buffer.from('Child input'));
  }
  nestedNative.close();
  await backend.stageRevert(nested.id, 'First_child_input');
  await input.deliver(nested.id, directory, { type: 'prompt', prompt: conversationPrompt.parse({ id: 'edited_child', text: 'Edited child input', files: [], context: [], agents: [], skills: [] }) });
  await backend.wait(nested.id, AbortSignal.timeout(10_000));
  const editedRecords = (await fs.readFile(path.join(directory, 'agent-backends', 'antigravity', 'profile', 'prompts.jsonl'), 'utf8')).trim().split('\n');
  const editedPrompt = JSON.parse(editedRecords[editedRecords.length - 1] ?? 'null');
  assert.deepEqual(editedPrompt.prompt, [{ type: 'text', text: FORK_NOTICE + '\n\n' }, { type: 'text', text: '[user 3]\nEdited child input' }]);
  assert.equal(runtime.pendingContext(nested.id).length, 0);
  assert.equal((await backend.messages(nested.id, {})).items.filter(record => record.info.id === `msg_fork_notice_${nested.id}`).length, 1);
  const editedNative = new DatabaseSync(path.join(nativeFolder, `${nested.nativeID}.db`));
  editedNative.prepare('INSERT INTO steps VALUES (?, 14, ?, ?)').run(4, Uint8Array.from([162, 1, 2, 24, 2]), Buffer.from('Edited child input'));
  editedNative.close();
  await backend.stageRevert(nested.id, 'edited_child');
  await backend.commitRevert(nested.id);
  assert.equal(runtime.pendingContext(nested.id).length, 1);
  await input.deliver(nested.id, directory, { type: 'prompt', prompt: conversationPrompt.parse({ id: 'replacement', text: 'Replacement', files: [], context: [], agents: [], skills: [] }) });
  await backend.wait(nested.id, AbortSignal.timeout(10_000));
  const replacementRecords = (await fs.readFile(path.join(directory, 'agent-backends', 'antigravity', 'profile', 'prompts.jsonl'), 'utf8')).trim().split('\n');
  assert.deepEqual(JSON.parse(replacementRecords[replacementRecords.length - 1] ?? 'null').prompt, [{ type: 'text', text: FORK_NOTICE + '\n\n' }, { type: 'text', text: '[user 3]\nReplacement' }]);
  assert.equal(runtime.pendingContext(nested.id).length, 0);
  step(2);
  const update = new Promise<void>(resolve => { streamed = resolve; });
  const quoteMetadata = { openchamberContext: { kind: 'chat-quote', quote: 'Quoted source', text: 'About this quote' } };
  await backend.send(source.id, { id: 'running', text: 'working', files: [], context: [{ id: 'quote', text: 'Quoted source', metadata: quoteMetadata }] });
  await update;
  const activeMessageID = runtime.owner(source.id)?.messageID;
  assert.ok(activeMessageID);
  runtime.tool(source.id, { id: 'active_call', messageID: activeMessageID, callID: 'active_mcp', namespace: 'file', name: 'edit', input: {}, started: 3, completed: 4, updateIndex: 1, result: { content: [{ type: 'text', text: 'Edited during active turn' }] } }, directory);
  const parentHistory = (await backend.messages(source.id, { order: 'asc' })).items;
  const btw = await backend.fork(source.id);
  assert.equal(backend.statuses()[source.id]?.type, 'busy');
  const inheritedHistory = (await backend.messages(btw.id, { order: 'asc' })).items;
  assert.equal(inheritedHistory.length, 8);
  const inheritedQuote = inheritedHistory.at(-4)?.info;
  assert.equal(inheritedQuote?.role, 'synthetic');
  assert.notEqual(inheritedQuote?.id, 'quote');
  assert.deepEqual(inheritedQuote?.metadata, quoteMetadata);
  const inheritedInput = inheritedHistory.at(-3);
  assert.ok(inheritedInput);
  const inheritedTurn = await backend.turn(btw.id, inheritedInput.info.id);
  assert.equal(inheritedTurn?.inputs[0]?.contextIDs[0], inheritedQuote?.id);
  assert.equal(inheritedQuote?.role === 'synthetic' && inheritedQuote.text, 'Quoted source');
  assert.deepEqual(inheritedHistory.at(-3)?.parts.map(part => part.type === 'text' && part.text), ['working']);
  const activeReply = inheritedHistory.at(-2);
  assert.ok(activeReply?.parts.some(part => part.type === 'text' && part.text === 'Quoted source\n\nworking'));
  assert.ok(activeReply?.parts.some(part => part.type === 'tool' && part.state.status === 'completed' && part.state.output === 'Edited during active turn'));
  const activeCopy = new DatabaseSync(path.join(nativeFolder, `${btw.nativeID}.db`));
  assert.equal(activeCopy.prepare('SELECT COUNT(*) AS count FROM steps').get()?.count, 6);
  activeCopy.close();
  await backend.send(btw.id, { id: 'btw_question', text: 'Side question', files: [], context: [] });
  await backend.wait(btw.id, AbortSignal.timeout(10_000));
  assert.equal((await backend.messages(btw.id, {})).items.length, 10);
  assert.deepEqual((await backend.messages(source.id, { order: 'asc' })).items, parentHistory);
  assert.equal(backend.statuses()[source.id]?.type, 'busy');
  assert.deepEqual(forks, [fork.id, cut.id, nested.id, btw.id]);
  step(3);
  await backend.send(source.id, { id: 'steering', text: 'Follow-up prompt', files: [], context: [{ id: 'followup_quote', text: 'Follow-up quote' }] });
  await backend.wait(source.id, AbortSignal.timeout(10_000));
  const cutFollowup = await backend.fork(source.id, 'steering');
  const retained = (await backend.messages(cutFollowup.id, { order: 'asc' })).items;
  assert.equal(retained.length, 8);
  assert.equal(retained.at(-2)?.parts.some(part => part.type === 'text' && part.text === 'Quoted source\n\nworking'), true);
  assert.equal(retained.some(record => record.info.role === 'synthetic' && record.info.text === 'Follow-up quote'), false);
  await backend.stageRevert(source.id, 'followup_quote');
  await backend.commitRevert(source.id);
  const original = await backend.turn(source.id, 'running');
  assert.ok(original);
  assert.equal(original.inputs.length, 1);
  assert.ok((await backend.message(source.id, original.inputs[0]?.assistantID ?? ''))?.parts.some(part => part.type === 'text' && part.text === 'Quoted source\n\nworking'));
  assert.equal((await backend.messages(source.id, {})).items.flatMap(record => record.parts).some(part => part.type === 'tool' && part.state.status === 'completed' && part.state.output === 'Edited during active turn'), true);
  assert.equal((await backend.messages(source.id, {})).items.length, 7);
  assert.equal(native.prepare('SELECT COUNT(*) AS count FROM steps').get()?.count, 6);
  await backend.send(source.id, { id: 'edited', text: 'Edited follow-up', files: [], context: [] });
  await backend.wait(source.id, AbortSignal.timeout(10_000));
  assert.equal((await backend.messages(source.id, {})).items.length, 9);
});
