import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import { afterEach, expect, it, vi } from 'vitest';
import plugin from './plugin.js';
import { createTurnDiffRuntime } from './runtime.js';
import { createConversationStorage } from '../agent-backends/conversation-storage.js';
import { registerTurnDiffRoutes } from './routes.js';

const cleanups = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.unstubAllEnvs(); });
async function harness() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'turn-diff-test-'));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  const dataDir = path.join(directory, '.host');
  let storage = createConversationStorage(dataDir);
  cleanups.push(() => storage.close());
  const runtime = createTurnDiffRuntime(dataDir, storage);
  const app = express();
  registerTurnDiffRoutes(app, express, runtime, req => req.headers.authorization === 'Bearer test');
  const listener = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
  cleanups.push(async () => { await runtime.close(); await new Promise(resolve => listener.close(resolve)); });
  const base = `http://127.0.0.1:${listener.address().port}`;
  vi.stubEnv('OPENCHAMBER_AGENT_TOOL_URL', base);
  vi.stubEnv('OPENCHAMBER_AGENT_TOOL_TOKEN', 'test');
  const hooks = {}, events = [];
  let wake, messages = [{ id: 'user', type: 'user' }, { id: 'assistant', type: 'assistant' }];
  const stop = await plugin.setup({ location: { directory }, session: { context: async () => messages },
    tool: { hook: async (name, run) => { hooks[name] = run; } },
    event: { subscribe: async function* ({ signal }) {
      signal.addEventListener('abort', () => wake?.(), { once: true });
      while (!signal.aborted) {
        if (!events.length) await new Promise(resolve => { wake = resolve; });
        while (events.length) { const { event, done } = events.shift(); yield event; done(); }
      }
    } },
  });
  cleanups.push(stop);
  return { directory, dataDir, get storage() { return storage; }, reopen: () => { storage.close(); storage = createConversationStorage(dataDir); return storage; }, runtime, context: value => { messages = value; },
    event: (type, data = {}) => new Promise(done => { events.push({ event: { type, data: { sessionID: 'session', assistantMessageID: 'assistant', ...data } }, done }); wake?.(); }),
    tool: async (file, text, messageID = 'assistant') => {
      const call = { sessionID: 'session', messageID, tool: 'execute', status: 'completed', result: {}, error: {} };
      await hooks['execute.before'](call);
      await runtime.record({ ...runtime.current('session'), messageID }, path.join(directory, file), 'write', () => fs.writeFile(path.join(directory, file), text));
      await hooks['execute.after'](call);
      return call.result.metadata.openchamberTurnDiff;
    },
    read: (turnID = 'user') => storage.diff('session', turnID),
    fetch: query => fetch(base + '/api/openchamber/turn-diffs?' + new URLSearchParams({ sessionID: 'session', ...query })),
  };
}

it('registers no-edit rounds and exposes summaries separately from exact entry bodies', async () => {
  const h = await harness();
  await h.event('session.step.started');
  expect(h.read()).toMatchObject({ sequence: 1, entries: [] });
  expect(await h.tool('code.txt', 'first\n')).toEqual({ turnID: 'user', revision: 1 });
  const summary = await (await h.fetch({ turnID: 'user' })).json();
  expect(summary.entries).toEqual([{ file: 'code.txt', entryID: expect.any(String), status: 'added', additions: 1, deletions: 0 }]);
  const body = await (await h.fetch({ turnID: 'user', entryID: summary.entries[0].entryID })).json();
  expect(body.patch).toContain('+first');
  await h.event('session.execution.succeeded');
  await expect(fs.stat(path.join(h.dataDir, 'turn-diffs', 'session', 'active', 'user'))).rejects.toHaveProperty('code', 'ENOENT');
  h.context([{ id: 'next', type: 'user' }, { id: 'reply', type: 'assistant' }]);
  await h.event('session.step.started', { assistantMessageID: 'reply' });
  const next = h.read('next');
  await h.event('session.step.started', { assistantMessageID: 'reply' });
  expect(h.read('next')).toEqual(next);
  expect(next.sequence).toBeGreaterThan(1);
  expect(next.entries).toEqual([]);
});

it('keeps disk baselines across reload and immutable history after later disk changes', async () => {
  const h = await harness();
  const file = path.join(h.directory, 'code.txt');
  await fs.writeFile(file, 'before\r\nlast');
  await h.tool('code.txt', 'middle\r\nlast');
  const resumed = createTurnDiffRuntime(h.dataDir, h.storage);
  const owner = { sessionID: 'session', turnID: 'user', directory: h.directory, messageID: 'assistant' };
  await resumed.begin(owner);
  await resumed.record(owner, file, 'write', () => fs.writeFile(file, 'after\r\nlast'));
  await resumed.finish('session');
  const stored = h.read();
  expect(stored.entries[0].patch).toContain('-before\r\n+after\r\n');
  expect(stored.entries[0].patch).toContain('\\ No newline at end of file');
  await fs.unlink(file);
  expect(h.read()).toEqual(stored);
});

it('settles in-flight mutations before finalizing their round', async () => {
  const h = await harness();
  const owner = { sessionID: 'session', turnID: 'user', directory: h.directory, messageID: 'assistant' };
  await h.runtime.begin(owner);
  let release, started;
  const waiting = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  const writing = h.runtime.record(owner, path.join(h.directory, 'pending.txt'), 'write', async () => { started(); await waiting; await fs.writeFile(path.join(h.directory, 'pending.txt'), 'saved\n'); });
  await ready;
  const finishing = h.runtime.finish('session');
  release();
  await Promise.all([writing, finishing]);
  expect(h.read().entries[0].patch).toContain('+saved');
  await expect(fs.stat(path.join(h.dataDir, 'turn-diffs', 'session', 'active', 'user'))).rejects.toHaveProperty('code', 'ENOENT');
});

it.each(['answered', 'cancelled'])('aligns an asynchronous question %s with its transcript boundary', async status => {
  const h = await harness();
  const user = { id: 'user', type: 'user' }, first = { id: 'first', type: 'assistant', finish: 'tool-calls' };
  h.context([user, first]);
  await h.tool('a', 'a\n', 'first');
  const response = { question_id: 'question', status, ...status === 'answered' && { answers: [{ question: 'Choice', answer: 'Yes' }] } };
  h.context([user, first, { id: 'reply', type: 'synthetic', metadata: { source: 'openchamber-async-question' }, text: JSON.stringify({ type: 'async_question_response', responses: [response] }) }, { id: 'second', type: 'assistant' }]);
  await h.tool('b', 'b\n', 'second');
  expect(h.read().entries.map(entry => entry.file)).toEqual(status === 'answered' ? ['a'] : ['a', 'b']);
  if (status === 'answered') expect(h.read('reply').entries.map(entry => entry.file)).toEqual(['b']);
});

it('converts an active manifest while retaining its captured baseline', async () => {
  const h = await harness();
  const owner = { sessionID: 'session', turnID: 'user', directory: h.directory, messageID: 'assistant' };
  await h.runtime.begin(owner);
  const active = path.join(h.dataDir, 'turn-diffs', 'session', 'active', 'user'), originals = path.join(active, 'originals');
  await fs.mkdir(originals, { recursive: true });
  const original = path.join(originals, 'original'), file = path.join(h.directory, 'code.txt');
  await fs.writeFile(original, 'before\n');
  await fs.writeFile(file, 'middle\n');
  await fs.writeFile(path.join(active, 'manifest.json'), JSON.stringify({ ...owner, temporaryDirectory: originals, files: { [file]: { original, existed: true } }, operations: { [file]: { original, existed: true, operationID: 'entry', closed: false } } }));
  h.storage.session('session', db => {
    db.exec('CREATE TABLE turn_diffs(turn_id TEXT PRIMARY KEY, data TEXT NOT NULL)');
    db.run('INSERT INTO turn_diffs VALUES (?, ?)', ['user', JSON.stringify({ version: 1, sessionID: 'session', turnID: 'user', directory: h.directory,
      files: [{ file: 'code.txt', status: 'modified', patch: '-before\n+middle' }], operations: [{ operationID: 'entry', file: 'code.txt', status: 'modified', patch: '-before\n+middle' }] })]);
    db.exec('DELETE FROM file_turns');
  });
  const storage = h.reopen();
  const resumed = createTurnDiffRuntime(h.dataDir, storage);
  await resumed.begin(owner);
  await resumed.record(owner, file, 'write', () => fs.writeFile(file, 'after\n'));
  const entries = storage.diff('session', 'user').entries;
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ entryID: 'entry', patch: expect.stringContaining('-before\n+after') });
  await resumed.finish('session');
});
