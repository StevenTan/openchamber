import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import { countText } from '@openchamber/sdk/conversations/o200k';
import { createOpenCodeClient } from '../openchamber-sessions/opencode-client.js';
import { createAntigravityBackend } from './antigravity.js';
import { createAntigravityAdapter } from './antigravity-adapter.js';
import { antigravityEvents } from './antigravity-events.js';
import { createOpenCodeAdapter } from './opencode-adapter.js';
import { createBackendRegistry } from './registry.js';
import { registerConversationRoutes } from './conversation-routes.js';
import { registerAgentBackendRoutes } from './routes.js';
import { createTurnDiffRuntime } from '../turn-diffs/runtime.js';
import { createToolPermissions } from '../agent-tool/permissions.js';
import { registerToolPermissionRoutes } from '../agent-tool/permission-routes.js';
import { createQuestionRuntime, createConversationQuestionSession } from '../agent-question/src/runtime.js';
import { registerQuestionFormRoutes } from '../agent-question/src/mcp.js';
import { createConversationStorage } from './conversation-storage.js';
import { createConversationRuntime } from './conversation-runtime.js';
import { createConversationTransfer } from './conversation-transfer.js';
import { createConversationCatalog } from './conversation-catalog.js';
import { createApplicationSessions } from './sessions.js';
import { createOpenChamberControlService } from '../openchamber-control/service.js';
import { createConversationInput, createConversationQueue } from './conversation-input.js';

test('conversation HTTP normalizes both backends and adopts the prepared native session', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'conversation-http-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const owners = new Map();
  const delivered = Promise.withResolvers();
  const cancellation = Promise.withResolvers();
  const nativeEvents = [];
  const compactionEvents = [];
  const storage = createConversationStorage(directory);
  let queue;
  const failCompaction = path.join(directory, 'agent-backends/antigravity/profile/fail-compaction');
  let compactionStops = false;
  const native = createAntigravityBackend({
    runtime: createConversationRuntime(storage, events => {
      for (const event of events) {
        if (event.type !== 'message.updated' || event.properties.info.role !== 'compaction') continue;
        compactionEvents.push(event.properties.info);
        assert.deepEqual(storage.message(event.properties.info.sessionID, event.properties.info.id).info, event.properties.info);
        if (compactionStops && event.properties.info.status === 'running') void native.abort(event.properties.info.sessionID);
      }
    }), storage,
    dataDir: directory, initializeSession: async () => {}, readInstructions: async () => [],
    environment: () => process.env, configureMcp: async () => {},
    publish: event => {
      if (event.type === 'session') nativeEvents.push(...antigravityEvents(event));
      if (event.type === 'turn') queue?.sessionStatus(event.sessionID, event.turn.completed ? 'idle' : 'busy');
      if (event.type !== 'turn' || !event.turn.completed) return;
      const record = storage.message(event.sessionID, event.turn.inputs.at(-1).id);
      const text = record?.info.role === 'synthetic' ? record.info.text : record?.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join('') ?? '';
      if (text.includes('Blue')) delivered.resolve(text);
      if (text.includes('cancelled')) cancellation.resolve(text);
    }, publishForm: () => {},
    registerSession: (id, previous) => { owners.delete(previous); owners.set(id, 'antigravity'); },
    turnDiffs: createTurnDiffRuntime(directory, storage, () => false),
  });
  t.after(() => native.close());
  const executable = path.join(directory, 'agy');
  const fixture = fileURLToPath(new URL('./antigravity.fixture.mjs', import.meta.url));
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  await fs.writeFile(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`, { mode: 0o700 });
  await native.configure({ binary: executable });
  const draft = await native.prepare(directory);
  const nativeID = draft.nativeID;
  const wire = { id: 'ses_standard', projectID: 'project', title: 'Standard', location: { directory }, agent: 'build', model: { providerID: 'codex', id: 'gpt' }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: 1, updated: 1 } };
  const user = { id: 'msg_standard', type: 'user', text: 'Hello', files: [], time: { created: 2 } };
  const assistant = { id: 'msg_standard_reply', type: 'assistant', agent: 'build', model: wire.model, finish: 'stop', content: [{ type: 'text', text: 'Standard reply' }], time: { created: 3, completed: 4 } };
  const calls = [];
  const upstreamForm = { id: 'frm_native', sessionID: wire.id, title: 'Choose', fields: [{ key: 'color', type: 'string' }], state: { status: 'pending' } };
  const upstreamPermission = { id: 'per_native', sessionID: wire.id, action: 'shell', resources: ['pwd'] };
  let pendingFailure = false;
  let statusFailure = false;
  let standardBusy = true;
  let importedID;
  let nativeInbox = [];
  const upstream = express();
  upstream.use(express.json());
  upstream.use((req, res) => {
    calls.push({ path: req.path, query: req.query, body: req.body, directory: req.get('x-opencode-directory') });
    if (req.path === '/api/session/active') return statusFailure ? res.status(503).json({ _tag: 'ServiceUnavailableError', message: 'Statuses unavailable' }) : res.json({ data: standardBusy ? { [wire.id]: { type: 'running' } } : {} });
    if (req.path.endsWith('/inbox')) return res.json({ data: nativeInbox });
    if (req.path.includes('/inbox/') && req.method === 'DELETE') { nativeInbox = nativeInbox.filter(item => item.id !== req.path.split('/').at(-1)); return res.status(204).end(); }
    if (/\/(model|agent|view)$/.test(req.path) && req.method === 'POST') return res.status(204).end();
    if (req.path === '/api/config') return res.json([{ type: 'document', info: { default_agent: 'build', model: 'codex/gpt' } }, { type: 'document', info: { default_agent: 'codex' } }]);
    if (req.path === '/api/form' || req.path === '/api/permission/request') {
      if (pendingFailure) return res.status(503).json({ _tag: 'ServiceUnavailableError', message: 'Pending requests unavailable' });
      return res.json({ location: { directory }, data: req.path === '/api/form' ? [upstreamForm] : [upstreamPermission] });
    }
    if (req.path.includes('/form/') || req.path.includes('/permission/')) return res.status(204).end();
    if (req.path.endsWith('/generate')) return res.json({ data: { text: 'OpenCode summary', tokens: wire.tokens, cost: 0 } });
    if (req.path === '/api/session' && req.body?.title?.startsWith('Transfer test')) {
      importedID = req.body.id;
      return res.json({ data: { ...wire, id: importedID } });
    }
    if (req.path === `/api/session/${importedID}` && req.method === 'GET') return res.json({ data: { ...wire, id: importedID } });
    if (req.path === `/api/session/${importedID}/message`) return res.json({ data: [], cursor: {} });
    if (req.path.endsWith('/compact')) return res.json({ data: { type: 'compaction', id: 'msg_compaction', sessionID: wire.id, time: { created: 1 } } });
    if (req.path.endsWith('/missing')) return res.status(404).json({ _tag: 'SessionNotFoundError', message: 'Missing' });
    if (req.path === '/api/session' && req.method === 'GET') return res.json(req.query.cursor ? { data: [{ ...wire, id: 'ses_standard_next' }], cursor: {} } : { data: [wire], cursor: { next: 'next-page' } });
    if (req.path.endsWith('/message') && req.method === 'GET') return res.json(req.query.cursor ? { data: [], cursor: {} } : { data: [user, assistant], cursor: { next: 'more' } });
    if (req.path.endsWith('/message/msg_standard')) return res.json({ data: user });
    if (req.path.endsWith('/message/msg_checkpoint')) return res.json({ data: {
      id: 'msg_checkpoint', type: 'compaction', status: 'completed', reason: 'auto',
      model: wire.model, summary: 'Finished', cost: 0, tokens: wire.tokens, time: { created: 5, completed: 6 },
      metadata: { openchamberSummary: true, openchamberHistorySpans: [['user', 0, 5]] },
      native: { messages: [
        { role: 'user', content: [{ type: 'text', text: '<recent-context>hello</recent-context>' }] },
        { role: 'assistant', content: [{ type: 'compaction', encrypted: 'opaque' }] },
      ] },
    } });
    if (req.method === 'DELETE') return res.status(204).end();
    return res.json({ data: wire });
  });
  const upstreamServer = upstream.listen(0, '127.0.0.1');
  await new Promise(resolve => upstreamServer.once('listening', resolve));
  t.after(() => new Promise(resolve => upstreamServer.close(resolve)));
  const announcedTransfers = [];
  let summaryGate;
  let summaryFinished = Promise.withResolvers();
  const openCodeHistory = createConversationRuntime(storage, changes => {
    for (const event of changes) {
      const info = event.properties.info;
      if (event.type === 'session.created') {
        announcedTransfers.push({ id: info.id, status: storage.messages(info.id, { limit: 1 }).items[0]?.info.status });
      }
      if (info?.metadata?.transferredFrom && info.status !== 'running') summaryFinished.resolve(info);
    }
  });
  t.after(() => openCodeHistory.close());
  const app = express();
  const client = folder => createOpenCodeClient({ baseUrl: `http://127.0.0.1:${upstreamServer.address().port}`, directory: folder });
  const catalog = createConversationCatalog(storage.catalog, { opencode: createOpenCodeAdapter(openCodeHistory, client), antigravity: createAntigravityAdapter(native) }, () => {});
  const indexed = await catalog.list({});
  assert.deepEqual(indexed.unavailableBackends, ['opencode']);
  assert.equal(calls.length, 0);
  await catalog.refresh();
  assert.equal((await catalog.list({})).unavailableBackends, undefined);
  const registry = createBackendRegistry(catalog.adapters, owners, native.ready, catalog.list);
  const application = createApplicationSessions({ openCode: async () => client(), registry });
  const inputApi = (id, directory) => registry.forSession(id).conversations({ directory });
  const events = [];
  const queuedSent = Promise.withResolvers();
  const queueOptions = {
    dataDir: directory, globalEventHub: { subscribeEvent: () => () => {}, subscribeStatus: () => () => {} },
    buildOpenCodeUrl: route => `http://127.0.0.1:${upstreamServer.address().port}${route}`, getOpenCodeAuthHeaders: () => ({}),
    input: () => input, dispatchQuietMs: 0,
    onPromptSent: queuedSent.resolve,
    backendForSession: id => owners.has(id) ? { isIdle: async () => !(await inputApi(id, directory).statuses())[id] } : undefined,
  };
  queue = createConversationQueue(queueOptions);
  let input = createConversationInput({ queue, runtime: openCodeHistory, api: inputApi, publish: changes => events.push(...changes) });
  t.after(async () => { queue.stop(); await queue.flush(); });
  const permissions = createToolPermissions({ file: path.join(directory, 'permissions.json'), readPolicy: async sessionID => ({ directory: sessionID === 'elsewhere' ? '/elsewhere' : directory, projectDirectory: directory, rules: [] }), publish: () => {} });
  const questions = createQuestionRuntime({ dataDir: directory, client: sessionID => ({ session: createConversationQuestionSession(registry.forSession(sessionID).conversations({ directory })) }), globalEventHub: { subscribeEvent: () => () => {}, subscribeStatus: () => () => {} }, deliver: async ({ sessionID, ...context }, options) => { await input.deliver(sessionID, directory, { type: 'context', context }, options); }, isSessionArchived: async () => false, isEnabled: () => true, retryMs: 1 });
  t.after(() => questions.stop());
  registerQuestionFormRoutes(questions, app, express);
  registerToolPermissionRoutes(app, express, { permissions, directory: async req => req.query.directory, listNative: async () => ({ location: { directory }, data: [upstreamPermission] }) });
  const transfer = createConversationTransfer({
    registry, storage, history: openCodeHistory,
    inheritFolder: async (_from, to) => {
      assert.ok(!storage.catalog.list({ global: true }).sessions.some(session => session.id === to));
      assert.throws(() => openCodeHistory.assertTransferReady(to), /transfer summary/);
    },
    summarize: async (source, prompt) => {
      if (summaryGate) { await summaryGate.promise; throw new Error('Summary unavailable'); }
      return source.backendID === 'antigravity'
        ? native.summarizeTransfer(source.id, prompt)
        : (await client(directory).session.generate({ sessionID: source.id, prompt })).text;
    },
  });
  for (const phase of ['native', 'opencode']) registerConversationRoutes(app, express, { registry, transfer, phase, abortTools: () => {}, permissions, input: { prompt: (...args) => input.prompt(...args), inbox: (...args) => input.inbox(...args), cancel: (...args) => input.cancel(...args), deliver: (...args) => input.deliver(...args), cancelled: (...args) => input.cancelled(...args) } });
  const listener = app.listen(0, '127.0.0.1');
  await new Promise(resolve => listener.once('listening', resolve));
  t.after(() => new Promise(resolve => listener.close(resolve)));
  const base = `http://127.0.0.1:${listener.address().port}`;
  const request = async (route, method = 'GET', body) => {
    const response = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...body && { body: JSON.stringify(body) } });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const root = '/api/conversations';
  const folder = `?directory=${encodeURIComponent(directory)}`;
  const created = await request(`${root}${folder}`, 'POST', { backendID: 'antigravity', id: 'ses_ag_http', title: 'Native', model: { providerID: 'antigravity', id: 'second' } });
  assert.equal(created.backendID, 'antigravity');
  assert.equal(created.model.id, 'second');
  assert.equal((await native.get(created.id)).nativeID, nativeID);
  assert.equal(created.turns, undefined);
  owners.set('ordinary-native-id', 'antigravity');
  assert.equal((await fetch(`${base}${root}/ordinary-native-id`)).status, 404);
  const standard = await request(`${root}${folder}`, 'POST', { backendID: 'opencode', title: 'Standard' });
  assert.equal(standard.backendID, 'opencode');
  assert.equal(standard.directory, directory);
  const skillFile = path.join(directory, '.agents', 'skills', 'http-skill', 'SKILL.md');
  await fs.mkdir(path.dirname(skillFile), { recursive: true });
  await fs.writeFile(skillFile, '---\nname: http-skill\ndescription: HTTP skill\n---\nHTTP_SKILL_BODY');
  for (const id of [created.id, standard.id]) {
    assert.deepEqual(await request(`${root}/${id}/skills`, 'POST', { names: ['http-skill', 'missing-skill'] }), {
      attached: [{ id: 'http-skill', name: 'http-skill' }], unresolved: ['missing-skill'],
    });
  }
  await request(`${root}/${standard.id}/prompt`, 'POST', { id: 'msg_skill', text: 'Use the skill', files: [], context: [], agents: [], skills: [{ id: 'http-skill' }] });
  const standardSkill = calls.findLast(call => call.path.endsWith('/synthetic'));
  assert.ok(standardSkill.body.text.includes('HTTP_SKILL_BODY'));
  assert.equal(standardSkill.body.metadata.openchamberPromptID, 'msg_skill');
  assert.ok(standardSkill.body.text.includes(skillFile));
  assert.equal(calls.findLast(call => call.path.endsWith('/prompt')).body.skills, undefined);
  const runtime = '/api/conversation-runtime';
  assert.deepEqual(await request(`${runtime}/configuration${folder}`), { defaultAgent: 'codex', defaultModel: 'codex/gpt' });
  assert.equal(calls.at(-1).directory, encodeURIComponent(directory));
  assert.deepEqual(await request(`${runtime}/configuration${folder}&backendID=antigravity`), { defaultAgent: 'antigravity' });
  const all = await request(`${root}?global=true&limit=2`);
  assert.deepEqual(all.sessions.map(session => session.backendID), ['antigravity', 'opencode']);
  assert.ok(all.cursor.next);
  assert.deepEqual((await request(`${root}?cursor=${all.cursor.next}`)).sessions.map(session => session.id), ['ses_standard']);
  await t.test('native and mixed session lists continue every backend through its final page', async () => {
    const extra = await native.create(directory, 'Native extra');
    const last = await native.create(directory, 'Native last');
    const ascending = [];
    for (const order of ['asc', 'desc']) {
      let next;
      const ids = [];
      do {
        const query = new URLSearchParams({ backendID: 'antigravity', limit: '1', order });
        if (next) query.set('cursor', next);
        const result = await request(`${root}?${query}`);
        assert.equal(result.sessions.length, 1);
        ids.push(result.sessions[0].id);
        next = result.cursor.next;
      } while (next);
      assert.deepEqual(new Set(ids), new Set([created.id, extra.id, last.id]));
      assert.equal(ids.length, 3);
      if (order === 'asc') ascending.push(...ids);
      else assert.deepEqual(ids, ascending.toReversed());
    }
    let next;
    const ids = [];
    do {
      const query = new URLSearchParams({ global: 'true', limit: '1' });
      if (next) query.set('cursor', next);
      const result = await request(`${root}?${query}`);
      assert.equal(result.sessions.length, 1);
      ids.push(...result.sessions.map(session => session.id));
      next = result.cursor.next;
    } while (next);
    assert.deepEqual(new Set(ids), new Set([standard.id, 'ses_standard_next', created.id, extra.id, last.id]));
    assert.equal(ids.length, 5);
    await native.remove(extra.id);
    await native.remove(last.id);
  });
  const messages = await request(`${root}/${standard.id}/message?limit=10&partShells=true&order=asc`);
  assert.equal(messages.items[0].info.role, 'user');
  assert.equal(messages.items[0].parts[0].text, 'Hello');
  assert.equal(messages.cursor.next, 'more');
  assert.equal(calls.findLast(call => call.path.endsWith('/message')).query.order, 'asc');
  assert.equal((await request(`${root}/${standard.id}/message/msg_standard`)).info.role, 'user');
  await request(`${root}/${standard.id}/view${folder}`, 'POST', { idle: 4 });
  assert.equal(calls.at(-1).path, `/api/session/${standard.id}/view`);
  assert.deepEqual(calls.at(-1).body, { idle: 4 });
  const control = createOpenChamberControlService({
    backendRegistry: registry, readSettingsFromDiskMigrated: async () => ({}), sanitizeProjects: () => [],
    buildOpenCodeUrl: route => `http://127.0.0.1:${upstreamServer.address().port}${route}`, getOpenCodeAuthHeaders: () => ({}),
    sessionService: {}, scheduledTaskService: {},
  });
  const reply = await control.execute('session.messages', { sessionId: standard.id, lastAssistant: true }, directory);
  assert.equal(reply.messages[0].text, 'Standard reply');
  const context = await request(`${root}/${created.id}/context`, 'POST', { text: 'Context: ' });
  await request(`${root}/${created.id}/prompt`, 'POST', { id: 'msg_native', text: 'Hello', files: [], context, agents: [], skills: [{ id: 'http-skill' }] });
  await native.wait(created.id, new AbortController().signal);
  const finished = await request(`${root}/${created.id}`);
  assert.equal(finished.time.idle, (await native.get(created.id)).turns.at(-1).completed);
  assert.ok(Number.isFinite(finished.time.idle));
  assert.equal(finished.time.viewed, undefined);
  await request(`${root}/${created.id}/view`, 'POST', { idle: finished.time.idle });
  const viewed = await request(`${root}/${created.id}`);
  assert.equal(viewed.time.viewed, finished.time.idle);
  assert.equal(viewed.time.updated, finished.time.updated);
  assert.ok(nativeEvents.some(event => event.type === 'session.patched' && event.properties.sessionID === created.id && event.properties.patch.time?.viewed === finished.time.idle));
  const history = await request(`${root}/${created.id}/message`);
  assert.deepEqual(history.items.map(item => item.info.role), ['assistant', 'user', 'synthetic', 'synthetic']);
  assert.ok(history.items[0].parts[0].text.startsWith('Context: Skill: http-skill'));
  assert.ok(history.items[0].parts[0].text.includes('HTTP_SKILL_BODY'));
  assert.ok(history.items[0].parts[0].text.includes(skillFile));
  assert.deepEqual(await request(`${root}/${created.id}/message/${history.items[0].info.id}`), history.items[0]);
  await t.test('native message pages retain direction and insertion order', async () => {
    for (const order of ['asc', 'desc']) {
      const records = [];
      let cursor;
      do {
        const query = new URLSearchParams({ limit: '1', order, ...cursor && { cursor } });
        const page = await request(`${root}/${created.id}/message?${query}`);
        assert.equal(page.items.length, 1);
        records.push(...page.items);
        cursor = page.cursor.next;
      } while (cursor);
      assert.deepEqual(records, order === 'desc' ? history.items : history.items.toReversed());
    }
    const trimmed = Buffer.from(JSON.stringify({ id: history.items[0].info.id, order: 'desc', direction: 'next' })).toString('base64url');
    const restored = await request(`${root}/${created.id}/message?limit=10&cursor=${trimmed}`);
    assert.deepEqual(restored.items, history.items.slice(1));
    assert.equal(restored.cursor.next, undefined);
  });
  await t.test('host inbox restores queued input and dispatches it after the running native turn', async () => {
    await native.send(created.id, { id: 'msg_queue_working', text: 'working', files: [], context: [], agents: [], skills: [] });
    const queued = { id: 'msg_queue_delivery', text: 'After working', files: [{ mime: 'text/plain', filename: 'note.txt', url: 'data:text/plain;base64,SGk=' }], context: [{ text: 'Queued context: ', metadata: { queue: true } }], agents: [], skills: [], metadata: { retained: true }, delivery: 'queue' };
    await request(`${root}/${created.id}/prompt`, 'POST', queued);
    const inbox = await request(`${root}/${created.id}/inbox`);
    assert.deepEqual(inbox.map(item => item.info.role), ['synthetic', 'user']);
    assert.equal(inbox[1].parts[1].url, queued.files[0].url);
    assert.deepEqual(inbox[1].info.metadata, queued.metadata);
    assert.equal(queue.sessionSnapshot(created.id).items.length, 0);
    await queue.flush();
    queue.stop();
    queue = createConversationQueue(queueOptions);
    input = createConversationInput({ queue, runtime: openCodeHistory, api: inputApi, publish: changes => events.push(...changes) });
    assert.deepEqual(await request(`${root}/${created.id}/inbox`), inbox);
    queue.start();
    const composer = text => ({ content: text, text, attachments: [], context: [], sendConfig: { providerID: 'antigravity', modelID: 'second' } });
    const first = await queue.enqueue(created.id, directory, composer('First queued row'));
    const second = await queue.enqueue(created.id, directory, composer('Second queued row'));
    await queue.reorder(created.id, [second.itemId, first.itemId]);
    assert.deepEqual((await queue.takeAll(created.id)).items.map(item => item.text), ['Second queued row', 'First queued row']);
    await queue.enqueue(created.id, directory, composer('Clear this row'));
    await queue.clear(created.id);
    assert.deepEqual(await request(`${root}/${created.id}/inbox`), inbox);
    const cancellation = { ...queued, id: 'msg_queue_cancelled', text: 'Cancel this' };
    await request(`${root}/${created.id}/prompt`, 'POST', cancellation);
    await request(`${root}/${created.id}/inbox/${cancellation.id}`, 'DELETE');
    assert.deepEqual((await request(`${root}/${created.id}/inbox`)).map(item => item.info.id), inbox.map(item => item.info.id));
    assert.ok(events.some(event => event.type === 'message.removed' && event.properties.messageID === cancellation.id));
    await native.send(created.id, { id: 'msg_queue_finish', text: 'Finish working', files: [], context: [], agents: [], skills: [] });
    await native.wait(created.id, AbortSignal.timeout(5_000));
    await queuedSent.promise;
    await native.wait(created.id, AbortSignal.timeout(5_000));
    const sent = await request(`${root}/${created.id}/message`);
    assert.ok(sent.items.some(item => item.info.id === queued.id));
    assert.ok(sent.items.some(item => item.info.id === inbox[0].info.id && item.info.role === 'synthetic' && item.info.text === queued.context[0].text));
    assert.equal(sent.items.some(item => item.info.id === cancellation.id), false);
    assert.deepEqual(await request(`${root}/${created.id}/inbox`), []);
    queue.stop();
    await queue.flush();
  });
  await t.test('composer queue delivers native attachments and context through the shared input', async () => {
    const sent = Promise.withResolvers();
    queue = createConversationQueue({ ...queueOptions, onPromptSent: sent.resolve });
    input = createConversationInput({ queue, runtime: openCodeHistory, api: inputApi, publish: changes => events.push(...changes) });
    queue.start();
    const filename = path.join(directory, 'queued-note.txt');
    await queue.enqueue(created.id, directory, {
      content: 'Composer input', text: 'Composer input',
      sendConfig: { providerID: 'antigravity', modelID: 'second', agent: 'build' },
      context: [{ kind: 'context', text: 'Quoted context', metadata: { quote: true }, instructions: 'Context instruction' }],
      attachments: [{ id: 'note', filename: 'queued-note.txt', mimeType: 'text/plain', size: 2, source: 'server', serverPath: filename, dataUrl: 'data:text/plain;base64,SGk=' }],
    });
    await sent.promise;
    await native.wait(created.id, new AbortController().signal);
    const messages = (await request(`${root}/${created.id}/message?limit=100&order=asc`)).items;
    const index = messages.findIndex(message => message.parts?.some(part => part.type === 'text' && part.text === 'Composer input'));
    assert.ok(index >= 2);
    assert.equal(messages[index - 2].info.text, 'Context instruction');
    assert.equal(messages[index - 1].info.text, 'Quoted context');
    assert.deepEqual(messages[index - 1].info.metadata, { quote: true });
    assert.equal(messages[index].parts.find(part => part.type === 'file').url, pathToFileURL(filename).href);
    assert.equal((await inputApi(created.id, directory).get(created.id)).model.id, 'second');
    queue.stop();
    await queue.flush();
  });

  await t.test('queued background context retains its description and metadata on native admission', async () => {
    const sent = Promise.withResolvers();
    queue = createConversationQueue({ ...queueOptions, onPromptSent: sent.resolve });
    input = createConversationInput({ queue, runtime: openCodeHistory, api: inputApi, publish: changes => events.push(...changes) });
    await native.send(created.id, { id: 'msg_context_busy', text: 'working', files: [], context: [] });
    queue.start();
    const context = { id: 'msg_context_answer', text: 'Background answer', description: 'Question answer', metadata: { question: 'retained' }, delivery: 'queue' };
    await input.deliver(created.id, directory, { type: 'context', context });
    const pending = await request(`${root}/${created.id}/inbox`);
    assert.equal(pending[0].info.id, context.id);
    assert.equal(pending[0].info.role, 'synthetic');
    assert.deepEqual(pending[0].info.metadata, context.metadata);
    await native.abort(created.id);
    await sent.promise;
    await native.wait(created.id, new AbortController().signal);
    const message = (await native.messages(created.id, {})).items.find(item => item.info.id === context.id);
    assert.equal(message.info.role, 'synthetic');
    assert.equal(message.info.description, context.description);
    assert.deepEqual(message.info.metadata, context.metadata);
    assert.deepEqual(await request(`${root}/${created.id}/inbox`), []);
    queue.stop();
    await queue.flush();
  });
  await t.test('OpenCode queues complete input in the host and admits steering immediately', async () => {
    const sent = Promise.withResolvers();
    queue = createConversationQueue({ ...queueOptions, onPromptSent: sent.resolve });
    input = createConversationInput({ queue, runtime: openCodeHistory, api: inputApi, publish: changes => events.push(...changes) });
    queue.start();
    const before = calls.length;
    const context = await request(`${root}/${standard.id}/context`, 'POST', { text: 'OpenCode context', metadata: { retained: true } });
    assert.equal(calls.slice(before).some(call => call.path.endsWith('/synthetic')), false);
    const prompt = { id: 'msg_standard_queued', text: 'Queued OpenCode', files: [{ mime: 'image/png', filename: 'image.png', url: 'data:image/png;base64,eA==' }], context, agents: [{ name: 'build' }], skills: [], metadata: { retained: true }, delivery: 'queue' };
    await request(`${root}/${standard.id}/prompt`, 'POST', prompt);
    const inbox = await request(`${root}/${standard.id}/inbox`);
    assert.deepEqual(inbox.map(item => item.info.role), ['synthetic', 'user']);
    assert.equal(calls.slice(before).some(call => call.path.endsWith('/prompt')), false);
    nativeInbox = [{ id: 'msg_backend_pending', type: 'user', payload: { text: 'Native steering' }, time: { created: 1 }, delivery: 'steer' }];
    assert.equal(await application.hasPendingInput(standard.id), true);
    assert.equal((await request(`${root}/${standard.id}/inbox`))[0].info.id, 'msg_backend_pending');
    await request(`${root}/${standard.id}/inbox/msg_backend_pending`, 'DELETE');
    assert.deepEqual(nativeInbox, []);
    assert.equal(await application.hasPendingInput(standard.id), false);
    await request(`${root}/${standard.id}/prompt`, 'POST', { ...prompt, id: 'msg_standard_steer', text: 'Steer now', context: [], delivery: 'steer', metadata: { openchamberUserOffset: 3 } });
    assert.equal(calls.findLast(call => call.path.endsWith('/prompt')).body.id, 'msg_standard_steer');
    assert.equal(calls.findLast(call => call.path.endsWith('/prompt')).body.metadata.openchamberUserOffset, 0);
    standardBusy = false;
    queue.sessionStatus(standard.id, 'idle');
    await sent.promise;
    const delivered = calls.findLast(call => call.path.endsWith('/prompt')).body;
    assert.equal(delivered.id, prompt.id);
    assert.equal(delivered.delivery, undefined);
    assert.deepEqual(delivered.files, [{ uri: prompt.files[0].url, name: 'image.png' }]);
    assert.deepEqual(delivered.agents, prompt.agents);
    assert.deepEqual(delivered.metadata, { ...prompt.metadata, openchamberOrigin: 'user', openchamberUserOffset: 0 });
    assert.equal(calls.findLast(call => call.path.endsWith('/synthetic')).body.id, inbox[0].info.id);
    assert.deepEqual(calls.findLast(call => call.path.endsWith('/model')).body.model, wire.model);
    assert.deepEqual(await request(`${root}/${standard.id}/inbox`), []);
    standardBusy = true;
    queue.stop();
  });
  await native.send(created.id, { id: 'msg_working', text: 'working', files: [], context: [], agents: [], skills: [] });
  assert.deepEqual(await request(`${runtime}/statuses${folder}`), { [wire.id]: { type: 'busy' }, [created.id]: { type: 'busy' } });
  statusFailure = true;
  assert.equal((await fetch(`${base}${runtime}/statuses${folder}`)).ok, false);
  assert.deepEqual(await request(`${runtime}/statuses${folder}&backendID=antigravity`), { [created.id]: { type: 'busy' } });
  statusFailure = false;
  await native.abort(created.id);
  await native.wait(created.id, new AbortController().signal);
  assert.deepEqual(await request(`${runtime}/statuses${folder}`), { [wire.id]: { type: 'busy' } });
  await request(`${root}/${created.id}`, 'PATCH', { title: 'Renamed' });
  assert.equal((await request(`${root}/${created.id}`)).title, 'Renamed');
  await t.test('host titles, archive and metadata drive both HTTP and application session reads', async () => {
    const before = calls.length;
    for (const session of [standard, created]) {
      const adapter = registry.forSession(session.id);
      await request(`${root}/${session.id}`, 'PATCH', { title: `Host ${session.backendID}` });
      await adapter.metadata.write(session.id, { pinned: true });
      await adapter.archive.setArchived(session.id, true);
      const info = await request(`${root}/${session.id}`);
      assert.equal(info.title, `Host ${session.backendID}`);
      assert.deepEqual(info.metadata, { pinned: true });
      assert.ok(info.time.archived);
      assert.equal((await application.get(session.id)).title, info.title);
      const stale = storage.catalog.record({ type: 'session.patched', properties: { sessionID: session.id, patch: { title: 'Native title', metadata: {}, time: { archived: null, updated: 123 } } } });
      assert.equal(stale.properties.patch.title, info.title);
      assert.deepEqual(stale.properties.patch.metadata, { pinned: true });
      assert.equal(stale.properties.patch.time.archived, info.time.archived);
      assert.equal((await request(`${root}?search=HOST&backendID=${session.backendID}${folder.replace('?', '&')}`)).sessions[0].id, session.id);
      assert.equal((await application.list({ archived: true, directory, search: info.title })).data[0].id, session.id);
      await adapter.archive.setArchived(session.id, false);
      await adapter.metadata.write(session.id, {});
      assert.equal((await request(`${root}/${session.id}`)).time.archived, undefined);
    }
    assert.equal(calls.length, before);
    assert.equal(await registry.forSession('missing').metadata.read('missing'), null);
  });
  await request(`${root}/${created.id}/interrupt`, 'POST');
  const approvalSession = await permissions.session(created.id);
  const granted = approvalSession.assert({ action: 'edit', resources: ['a.txt'], save: ['a.txt'] }, new AbortController().signal);
  const ownPermission = permissions.list()[0].request;
  pendingFailure = true;
  assert.deepEqual((await request(`/api/conversation-requests/permissions${folder}&backendID=antigravity`)).map(item => item.id), [ownPermission.id]);
  assert.ok(Array.isArray(await request(`/api/conversation-requests/forms${folder}&backendID=antigravity`)));
  pendingFailure = false;
  assert.deepEqual((await request(`/api/conversation-requests/permissions${folder}`)).map(item => item.id), [upstreamPermission.id, ownPermission.id]);
  const permitted = await fetch(`${base}${root}/${created.id}/permission/${ownPermission.id}/reply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'once' }) });
  assert.equal(permitted.status, 204);
  await granted;
  assert.deepEqual((await request(`/api/conversation-requests/permissions${folder}`)).map(item => item.id), [upstreamPermission.id]);
  const otherApproval = await permissions.session('elsewhere');
  const rejected = otherApproval.assert({ action: 'edit', resources: ['b.txt'], save: [] }, new AbortController().signal);
  const rejection = assert.rejects(rejected, /Stop/);
  const otherPermission = permissions.list()[0].request;
  assert.deepEqual((await request(`/api/conversation-requests/permissions${folder}`)).map(item => item.id), [upstreamPermission.id]);
  assert.equal((await fetch(`${base}${root}/elsewhere/permission/${otherPermission.id}/reply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'reject', message: 'Stop' }) })).status, 204);
  await rejection;
  await request(`${root}/${wire.id}/permission/${upstreamPermission.id}/reply${folder}`, 'POST', { decision: 'always', message: 'Approved' });
  assert.deepEqual(calls.at(-1).body, { decision: 'always', message: 'Approved' });
  const question = await questions.ask({ sessionID: created.id, callID: 'color', input: { questions: [{ title: 'Color', options: ['Blue', 'Green'] }] } });
  assert.deepEqual((await request(`/api/conversation-requests/forms${folder}`)).map(item => item.id), [upstreamForm.id, question.question_id]);
  assert.deepEqual((await request('/api/conversation-requests/forms?directory=/elsewhere')).map(item => item.id), [upstreamForm.id]);
  const answered = await fetch(`${base}${root}/${created.id}/form/${question.question_id}/reply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answer: { q0: 'Blue' } }) });
  assert.equal(answered.status, 204);
  assert.match(await delivered.promise, /Blue/);
  assert.deepEqual((await request(`/api/conversation-requests/forms${folder}`)).map(item => item.id), [upstreamForm.id]);
  const cancelledQuestion = await questions.ask({ sessionID: created.id, callID: 'cancel-color', input: { questions: [{ title: 'Another color' }] } });
  assert.equal((await fetch(`${base}${root}/${created.id}/form/${cancelledQuestion.question_id}`, { method: 'DELETE' })).status, 204);
  assert.match(await cancellation.promise, /cancelled/);
  assert.deepEqual((await request(`/api/conversation-requests/forms${folder}`)).map(item => item.id), [upstreamForm.id]);
  await request(`${root}/${wire.id}/form/${upstreamForm.id}/reply${folder}`, 'POST', { answer: { color: 'Green', count: 3, enabled: true, tags: ['one', 'two'] } });
  assert.deepEqual(calls.at(-1).body.answer, { color: 'Green', count: 3, enabled: true, tags: ['one', 'two'] });
  await request(`${root}/${wire.id}/form/${upstreamForm.id}${folder}`, 'DELETE', { message: 'Skip' });
  assert.equal(calls.at(-1).query.message, 'Skip');
  pendingFailure = true;
  assert.equal((await fetch(`${base}/api/conversation-requests/forms${folder}`)).ok, false);
  pendingFailure = false;
  const failure = await fetch(`${base}${root}/missing`);
  assert.equal(failure.status, 404);
  assert.equal((await failure.json()).tag, 'SessionNotFoundError');
  await request(`${root}/${standard.id}/compact${folder}`, 'POST');
  assert.equal(calls.at(-1).path, `/api/session/${standard.id}/compact`);
  const replacement = await request(`${root}/${standard.id}/message/msg_checkpoint/checkpoint${folder}`);
  assert.match(replacement.items[0].text, /<summary>\nFinished\n<\/summary>/);
  assert.deepEqual(replacement.items.slice(1), [
    { role: 'user', text: '<recent-context>hello</recent-context>', spans: [['user', 0, 5]] },
    { role: 'assistant', encryptedBytes: 6 },
  ]);
  const upstreamCalls = calls.length;
  await request(`${root}/${created.id}/compact${folder}`, 'POST');
  assert.equal(calls.length, upstreamCalls);
  assert.deepEqual(compactionEvents.map(info => info.status), ['running', 'completed']);
  assert.equal(compactionEvents[0].id, compactionEvents[1].id);
  const compacted = await request(`${root}/${created.id}/message`);
  const checkpoint = compacted.items.find(item => item.info.id === compactionEvents[1].id);
  assert.equal(checkpoint.info.role, 'compaction');
  assert.equal(checkpoint.info.status, 'completed');
  assert.equal(checkpoint.info.summary, 'Private handoff');
  assert.deepEqual(checkpoint.info.tokens, compactionEvents[1].tokens);
  const checkpointBody = await request(`${root}/${created.id}/message/${checkpoint.info.id}/checkpoint`);
  assert.equal(checkpointBody.items[0].tokens.total, countText(checkpointBody.items[0].text));
  assert.match(checkpointBody.items[0].text, /<summary>[\s\S]*Private handoff[\s\S]*<recent-context>/);
  assert.doesNotMatch(JSON.stringify(compacted), /openchamber_compaction/);
  assert.doesNotMatch(JSON.stringify(compacted.items.filter(item => item !== checkpoint)), /Private handoff/);
  await request(`${root}/${created.id}/prompt${folder}`, 'POST', { id: 'msg_after_compact', text: 'Continue after compact', files: [], context: [], agents: [], skills: [] });
  await native.wait(created.id, new AbortController().signal);
  assert.equal((await native.get(created.id)).nativeID, nativeID);
  assert.ok(storage.message(created.id, 'msg_after_compact'));
  await fs.writeFile(failCompaction, '');
  assert.equal((await fetch(`${base}${root}/${created.id}/compact${folder}`, { method: 'POST' })).status, 500);
  assert.deepEqual(compactionEvents.slice(2).map(info => info.status), ['running', 'failed']);
  assert.equal(compactionEvents[2].id, compactionEvents[3].id);
  assert.ok(storage.messages(created.id, { limit: 2 }).items.some(item => item.info.role === 'compaction' && item.info.status === 'failed'));
  const failedTurn = storage.session(created.id, db => JSON.parse(db.get('SELECT data FROM turns ORDER BY sequence DESC LIMIT 1').data));
  await request(`${root}/${created.id}/prompt${folder}`, 'POST', { id: 'msg_after_failed_compact', text: 'Continue after failed compact', files: [], context: [], agents: [], skills: [] });
  await native.wait(created.id, new AbortController().signal);
  const continuedTurn = storage.session(created.id, db => JSON.parse(db.get('SELECT data FROM turns ORDER BY sequence DESC LIMIT 1').data));
  assert.equal(continuedTurn.inputs[0].nativeIndex, failedTurn.inputs[0].nativeIndex);
  await fs.unlink(failCompaction);
  compactionStops = true;
  await request(`${root}/${created.id}/compact${folder}`, 'POST');
  assert.deepEqual(compactionEvents.slice(4).map(info => info.status), ['running', 'failed']);
  assert.equal(compactionEvents[4].id, compactionEvents[5].id);
  assert.equal(compactionEvents[5].error.type, 'MessageAbortedError');
  assert.equal((await native.statuses())[created.id], undefined);
  await t.test('both transfer directions summarize short histories, copy records and wait for input', async () => {
    standardBusy = false;
    summaryGate = Promise.withResolvers();
    storage.memory.store({ key: 'example', value: 42 }, standard.id);
    const image = { type: 'file', id: 'file_a', messageID: user.id, sessionID: standard.id, mime: 'image/png', url: 'data:image/png;base64,YWJj' };
    const saved = storage.outputs.attachment(standard.id, user.id, image);
    const copy = await request(`${root}/${standard.id}/transfer${folder}`, 'POST');
    assert.equal(copy.backendID, 'antigravity');
    assert.equal(copy.model.id, 'fixture');
    assert.deepEqual(announcedTransfers, [{ id: copy.id, status: 'running' }]);
    const initial = storage.messages(copy.id, { order: 'asc' }).items;
    assert.deepEqual(initial.map(m => m.info.role), ['user', 'assistant', 'compaction']);
    const notice = initial.at(-1).info;
    assert.equal(notice.status, 'running');
    assert.equal(notice.model.id, wire.model.id);
    await request(`${root}/${copy.id}/model${folder}`, 'POST', { providerID: 'antigravity', id: 'second' });
    const send = delivery => fetch(`${base}${root}/${copy.id}/prompt${folder}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'msg_early', text: 'early', delivery, context: [], files: [], agents: [], skills: [] }) });
    assert.equal((await send()).status, 409);
    assert.equal((await send('queue')).status, 409);
    summaryGate.resolve();
    const failure = await summaryFinished.promise;
    assert.equal(failure.status, 'failed');
    assert.equal(failure.error.message, 'Summary unavailable');
    assert.equal((await send()).status, 409);
    assert.equal(openCodeHistory.pendingContext(copy.id).length, 0);
    summaryFinished = Promise.withResolvers();
    summaryGate = undefined;
    await request(`${root}/${copy.id}/transfer/retry${folder}`, 'POST');
    assert.equal((await summaryFinished.promise).id, notice.id);
    assert.equal((await inputApi(copy.id, directory).get(copy.id)).model.id, 'second');
    assert.match(calls.findLast(c => c.path.endsWith('/generate')).body.prompt, /openchamber_compaction/);
    assert.equal((await native.get(copy.id)).turns.length, 0);
    const first = storage.messages(copy.id, { order: 'asc' }).items;
    assert.deepEqual(first.map(m => m.info.role), ['user', 'assistant', 'compaction']);
    assert.equal(first.at(-1).info.summary, 'OpenCode summary');
    assert.ok(native.finalReplyIDs(copy.id).has(first[1].info.id));
    assert.match(openCodeHistory.pendingContext(copy.id)[0].text, /OpenCode summary[\s\S]*Hello/);
    const transferText = openCodeHistory.pendingContext(copy.id)[0].text;
    const spans = first.at(-1).info.metadata.openchamberHistorySpans;
    const tokens = first.at(-1).info.metadata.openchamberHistoryO200k;
    assert.equal(tokens.total, countText(transferText));
    assert.deepEqual(spans.map(([section]) => section), ['other', 'user', 'assistant']);
    assert.doesNotMatch(transferText, /openchamberHistorySpans/);
    assert.deepEqual(await request(`${root}/${copy.id}/message/${notice.id}/checkpoint${folder}`), {
      pending: true, items: [{ role: 'user', text: transferText, spans, tokens }],
    });
    assert.equal(storage.memory.list(copy.id, 20)[0].key, 'example');
    storage.outputs.remove(standard.id);
    assert.equal(await fs.readFile(saved, 'utf8'), 'abc');
    await native.rename(copy.id, 'Transfer test');
    summaryFinished = Promise.withResolvers();
    const immediate = await request(`${root}/${copy.id}/transfer${folder}`, 'POST');
    assert.equal((await summaryFinished.promise).status, 'completed');
    const prompts = await fs.readFile(path.join(directory, 'agent-backends/antigravity/profile/prompts.jsonl'), 'utf8');
    assert.match(JSON.parse(prompts.trim().split('\n').at(-1)).prompt.at(-1).text, /OpenCode summary/);
    await request(`${root}/${immediate.id}`, 'DELETE');
    await request(`${root}/${copy.id}/prompt${folder}`, 'POST', { id: 'msg_next', text: 'usage', files: [], context: [], agents: [], skills: [] });
    await native.wait(copy.id, new AbortController().signal);
    assert.equal(openCodeHistory.pendingContext(copy.id).length, 0);
    const delivered = await fs.readFile(path.join(directory, 'agent-backends/antigravity/profile/prompts.jsonl'), 'utf8');
    assert.match(delivered.slice(prompts.length), /OpenCode summary/);
    assert.equal(JSON.parse(delivered.trim().split('\n').at(-1)).prompt.at(-1).text, '[user 2]\nusage');
    await assert.rejects(native.stageRevert(copy.id, first[0].info.id), /read-only/);
    const before = storage.messages(copy.id, { order: 'asc' }).items;
    summaryFinished = Promise.withResolvers();
    const restored = await request(`${root}/${copy.id}/transfer${folder}`, 'POST');
    assert.equal((await summaryFinished.promise).status, 'completed');
    assert.equal(restored.id, importedID);
    assert.deepEqual(announcedTransfers.map(event => event.id), [copy.id, immediate.id, restored.id]);
    assert.deepEqual(storage.messages(copy.id, { order: 'asc' }).items, before);
    await request(`${root}/${copy.id}`, 'DELETE');
    const api = inputApi(restored.id, directory);
    const records = [];
    let cursor;
    do {
      const page = await api.messages(restored.id, { limit: 2, order: 'desc', cursor });
      records.push(...page.items);
      cursor = page.cursor.next;
    } while (cursor);
    assert.equal(records.length, before.length + 1);
    assert.equal(records[0].info.summary, 'Private handoff');
    const trimmed = Buffer.from(JSON.stringify({ id: records[1].info.id, order: 'desc', direction: 'next' })).toString('base64url');
    assert.equal((await api.messages(restored.id, { cursor: trimmed })).items[0].info.id, records[2].info.id);
    assert.equal(await fs.readFile(saved, 'utf8'), 'abc');
    assert.equal((await api.message(restored.id, await api.userMessageID(restored.id, 1))).parts[0].text, 'Hello');
    assert.equal(storage.memory.list(restored.id, 20)[0].key, 'example');
    assert.match(openCodeHistory.pendingContext(restored.id)[0].text, /Private handoff/);
    const earlier = records.find(item => item.info.summary === 'OpenCode summary');
    assert.deepEqual(await request(`${root}/${restored.id}/message/${earlier.info.id}/checkpoint${folder}`), {
      items: [{ role: 'user', text: transferText, spans, tokens }],
    });
    assert.deepEqual(await request(`${root}/${restored.id}/message/${records[0].info.id}/checkpoint${folder}`), {
      pending: true, items: [{ role: 'user', text: openCodeHistory.pendingContext(restored.id)[0].text,
        spans: records[0].info.metadata.openchamberHistorySpans, tokens: records[0].info.metadata.openchamberHistoryO200k }],
    });
    const start = calls.length;
    for (const text of ['first', 'second']) {
      await request(`${root}/${restored.id}/prompt${folder}`, 'POST', { id: 'msg_' + text, text, files: [], context: [], agents: [], skills: [] });
    }
    const sent = calls.slice(start).filter(c => c.path.endsWith('/synthetic') || c.path.endsWith('/prompt'));
    assert.deepEqual(sent.map(call => call.path.split('/').at(-1)), ['synthetic', 'prompt', 'prompt']);
    assert.match(sent[0].body.text, /Private handoff/);
    assert.equal(sent[0].body.metadata.openchamberUserOffset, 2);
    assert.deepEqual(sent.slice(1).map(call => call.body.metadata.openchamberUserOffset), [2, 2]);
    assert.deepEqual(sent.slice(1).map(call => call.body.text), ['first', 'second']);
    assert.equal(sent[0].body.resume, false);
    assert.equal(openCodeHistory.pendingContext(restored.id).length, 0);
    await request(`${root}/${restored.id}`, 'DELETE');
    await assert.rejects(fs.access(saved), { code: 'ENOENT' });
  });
  await request(`${root}/${created.id}`, 'DELETE');
  assert.equal((await fetch(`${base}${root}/${created.id}`)).status, 404);
});

test('Antigravity batch deletion publishes children first and preserves a failed branch', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-delete-tree-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const storage = createConversationStorage(directory);
  const diffs = createTurnDiffRuntime(directory, storage, () => false);
  let failID;
  const events = [];
  const native = createAntigravityBackend({
    dataDir: directory, storage, runtime: createConversationRuntime(storage),
    environment: () => process.env, configureMcp: async () => {}, readInstructions: async () => [],
    initializeSession: async () => {}, publishForm: () => {},
    publish: event => { if (event.type === 'deleted') events.push(event.sessionID); },
    turnDiffs: { ...diffs, async remove(id) {
      if (id === failID) throw new Error('Could not remove turn diffs');
      await diffs.remove(id);
    } },
  });
  t.after(async () => { await native.close(); await diffs.close(); storage.close(); });
  const executable = path.join(directory, 'agy');
  const fixture = fileURLToPath(new URL('./antigravity.fixture.mjs', import.meta.url));
  await fs.writeFile(executable, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o700 });
  await native.configure({ binary: executable });
  const app = express();
  registerAgentBackendRoutes(app, express, native);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const created = await native.create(directory, 'Root');
  const branch = await native.create(directory, 'Branch');
  const leaf = await native.create(directory, 'Leaf');
  const sibling = await native.create(directory, 'Sibling');
  for (const [id, parentID] of [[branch.id, created.id], [leaf.id, branch.id], [sibling.id, created.id]]) {
    storage.catalog.change(id, storage.catalog.get(id), { delegation: { parentID, name: id } });
  }
  const ids = [created.id, leaf.id, sibling.id, branch.id];
  const listed = { ...storage.catalog.get(sibling.id), id: 'ses_ag_catalog_only' };
  const deleteBatch = async ids => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/agent/antigravity/sessions/delete`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids, blocked: [] }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  failID = leaf.id;
  const partial = await deleteBatch(ids);
  assert.deepEqual(partial.deletedIds, [sibling.id]);
  assert.deepEqual(partial.errors, { [leaf.id]: 'Could not remove turn diffs' });
  assert.deepEqual(new Set(partial.failedIds), new Set([leaf.id, branch.id, created.id]));
  assert.equal(storage.catalog.get(leaf.id).parentID, branch.id);
  assert.equal(storage.catalog.get(branch.id).parentID, created.id);
  assert.deepEqual(events, [sibling.id]);
  failID = undefined;
  assert.deepEqual(await deleteBatch([created.id, leaf.id, branch.id]), {
    deletedIds: [leaf.id, branch.id, created.id], failedIds: [], errors: {},
  });
  assert.deepEqual(events, [sibling.id, leaf.id, branch.id, created.id]);
  storage.catalog.save(listed, 'antigravity');
  assert.deepEqual(await deleteBatch([listed.id]), { deletedIds: [listed.id], failedIds: [], errors: {} });
  assert.equal(storage.catalog.get(listed.id), undefined);
  assert.equal(events.at(-1), listed.id);
});
