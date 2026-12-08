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
async function harness(isWorking = () => false) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'turn-diff-test-'));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  const dataDir = path.join(directory, '.host');
  let storage = createConversationStorage(dataDir);
  cleanups.push(() => storage.close());
  const runtime = createTurnDiffRuntime(dataDir, storage, isWorking);
  const app = express();
  registerTurnDiffRoutes(app, express, runtime, req => req.headers.authorization === 'Bearer test');
  const listener = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
  cleanups.push(async () => { await runtime.close(); await new Promise(resolve => listener.close(resolve)); });
  const base = `http://127.0.0.1:${listener.address().port}`;
  vi.stubEnv('OPENCHAMBER_AGENT_TOOL_URL', base);
  vi.stubEnv('OPENCHAMBER_AGENT_TOOL_TOKEN', 'test');
  const hooks = {}, events = [];
  let wake, messages = [{ id: 'user', type: 'user' }, { id: 'assistant', type: 'assistant' }];
  const saveContext = value => {
    messages = value;
    storage.saveMessages(value.map(message => ({
      info: { ...message, id: message.id, sessionID: 'session', role: message.type, time: { created: Date.now() } },
      parts: message.hidden || message.type === 'synthetic' ? [] : [{ id: `${message.id}-text`, sessionID: 'session', messageID: message.id, type: 'text', text: message.text ?? message.id }],
    })));
  };
  saveContext(messages);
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
  return { directory, dataDir, get storage() { return storage; }, reopen: () => { storage.close(); storage = createConversationStorage(dataDir); return storage; }, runtime, context: saveContext,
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
  expect(summary.entries).toEqual([{ file: 'code.txt', entryID: expect.any(String), status: 'added', additions: 1, deletions: 0, afterNode: { kind: 'file', mode: expect.any(Number) } }]);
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
  const resumed = createTurnDiffRuntime(h.dataDir, h.storage, () => false);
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
  await h.runtime.finish('session');
  if (status === 'answered') {
    expect(await h.runtime.apply('session', 'user', 'undo')).toEqual({ status: 'not-latest', files: [] });
    expect(await h.runtime.apply('session', 'reply', 'undo')).toEqual({ status: 'success', action: 'reapply' });
    expect(await fs.readFile(path.join(h.directory, 'a'), 'utf8')).toBe('a\n');
    await expect(fs.stat(path.join(h.directory, 'b'))).rejects.toHaveProperty('code', 'ENOENT');
  }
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
  const resumed = createTurnDiffRuntime(h.dataDir, storage, () => false);
  await resumed.begin(owner);
  await resumed.record(owner, file, 'write', () => fs.writeFile(file, 'after\n'));
  const entries = storage.diff('session', 'user').entries;
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ entryID: 'entry', patch: expect.stringContaining('-before\n+after') });
  await resumed.finish('session');
});

it('undoes and reapplies the complete latest reply across edits, empty files and file lifecycles', async () => {
  const h = await harness();
  const file = path.join(h.directory, 'code.txt');
  const owner = { sessionID: 'session', turnID: 'user', directory: h.directory, messageID: 'assistant' };
  await fs.writeFile(file, 'before\r\nlast');
  await h.tool('code.txt', 'middle\r\nlast');
  await h.runtime.record(owner, file, 'remove', () => fs.unlink(file));
  await h.runtime.record(owner, file, 'create', () => fs.writeFile(file, 'after\r\nlast'));
  await h.tool('empty', '');
  const temporary = path.join(h.directory, 'temporary');
  await h.tool('temporary', 'temporary\n');
  await h.runtime.record(owner, temporary, 'remove', () => fs.unlink(temporary));
  await h.runtime.finish('session');
  const result = await fetch(new URL('/api/openchamber/turn-diffs/apply', process.env.OPENCHAMBER_AGENT_TOOL_URL), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionID: 'session', turnID: 'user', action: 'undo' }),
  });
  expect(await result.json()).toEqual({ status: 'success', action: 'reapply' });
  expect(await fs.readFile(file, 'utf8')).toBe('before\r\nlast');
  await expect(fs.stat(path.join(h.directory, 'empty'))).rejects.toHaveProperty('code', 'ENOENT');
  await expect(fs.stat(temporary)).rejects.toHaveProperty('code', 'ENOENT');
  const resumed = createTurnDiffRuntime(h.dataDir, h.reopen(), () => false);
  expect((await resumed.read('session', 'user')).action).toBe('reapply');
  expect(await resumed.apply('session', 'user', 'reapply')).toEqual({ status: 'success', action: 'undo' });
  expect(await fs.readFile(file, 'utf8')).toBe('after\r\nlast');
  expect(await fs.readFile(path.join(h.directory, 'empty'), 'utf8')).toBe('');
  await expect(fs.stat(temporary)).rejects.toHaveProperty('code', 'ENOENT');
});

it('leaves every workspace file unchanged when undo or reapply has a conflict', async () => {
  const h = await harness();
  const a = path.join(h.directory, 'a'), b = path.join(h.directory, 'b');
  await fs.writeFile(a, 'before a\n');
  await fs.writeFile(b, 'before b\n');
  await h.tool('a', 'after a\n');
  await h.tool('b', 'after b\n');
  await h.runtime.finish('session');
  await fs.writeFile(b, 'hand edited\n');
  expect(await h.runtime.apply('session', 'user', 'undo')).toEqual({ status: 'conflict', files: ['b'] });
  expect(await fs.readFile(a, 'utf8')).toBe('after a\n');
  expect(await fs.readFile(b, 'utf8')).toBe('hand edited\n');
  expect((await h.runtime.read('session', 'user')).action).toBe('undo');
  await fs.writeFile(b, 'after b\n');
  expect((await h.runtime.apply('session', 'user', 'undo')).status).toBe('success');
  await fs.writeFile(a, 'another hand edit\n');
  expect(await h.runtime.apply('session', 'user', 'reapply')).toEqual({ status: 'conflict', files: ['a'] });
  expect(await fs.readFile(a, 'utf8')).toBe('another hand edit\n');
  expect(await fs.readFile(b, 'utf8')).toBe('before b\n');
});

it('limits file actions to an idle latest reply with retained patches', async () => {
  let working = true;
  const h = await harness(() => working);
  await h.tool('a', 'after\n');
  await h.runtime.finish('session');
  expect(await h.runtime.apply('session', 'user', 'undo')).toEqual({ status: 'busy', files: [] });
  working = false;
  h.context([{ id: 'next', type: 'user' }, { id: 'reply', type: 'assistant' }]);
  await h.runtime.begin({ sessionID: 'session', turnID: 'next', directory: h.directory });
  await h.runtime.finish('session');
  expect(await h.runtime.apply('session', 'user', 'undo')).toEqual({ status: 'not-latest', files: [] });
  h.storage.saveDiff({ version: 2, sessionID: 'session', turnID: 'next', directory: h.directory, entries: [{ entryID: 'omitted', file: 'large', status: 'modified', patchOmitted: 'size' }] });
  expect(await h.runtime.apply('session', 'next', 'undo')).toEqual({ status: 'unavailable', files: ['large'] });
  expect(await fs.readFile(path.join(h.directory, 'a'), 'utf8')).toBe('after\n');
});

it('includes hidden input boundaries in the latest displayed reply', async () => {
  const h = await harness();
  await h.tool('first', 'first\n');
  h.context([{ id: 'user', type: 'user' }, { id: 'assistant', type: 'assistant' }, { id: 'hidden', type: 'user', hidden: true }, { id: 'second', type: 'assistant' }]);
  await h.tool('second', 'second\n', 'second');
  h.context([{ id: 'user', type: 'user' }, { id: 'assistant', type: 'assistant' }, { id: 'hidden', type: 'user', hidden: true }, { id: 'second', type: 'assistant' }, { id: 'empty', type: 'user', hidden: true }, { id: 'last', type: 'assistant' }]);
  await h.event('session.step.started', { assistantMessageID: 'last' });
  await h.runtime.finish('session');
  expect((await h.runtime.read('session', 'user')).action).toBe('undo');
  expect(await h.runtime.apply('session', 'user', 'undo')).toEqual({ status: 'success', action: 'reapply' });
  await expect(fs.stat(path.join(h.directory, 'first'))).rejects.toHaveProperty('code', 'ENOENT');
  await expect(fs.stat(path.join(h.directory, 'second'))).rejects.toHaveProperty('code', 'ENOENT');
  expect((await h.runtime.read('session', 'hidden')).action).toBe('reapply');
});

it('restores executable files, symbolic links and case-only renamed paths', async () => {
  const h = await harness();
  const owner = { sessionID: 'session', turnID: 'user', directory: h.directory, messageID: 'assistant' };
  const executable = path.join(h.directory, 'run.sh'), link = path.join(h.directory, 'shortcut');
  const lower = path.join(h.directory, 'lower.txt'), upper = path.join(h.directory, 'Lower.txt');
  await fs.writeFile(executable, '#!/bin/sh\necho hi\n', { mode: 0o755 });
  await fs.symlink('run.sh', link);
  await fs.writeFile(lower, 'rename\n');
  await h.runtime.begin(owner);
  await h.runtime.record(owner, executable, 'remove', () => fs.unlink(executable));
  await h.runtime.record(owner, link, 'remove', () => fs.unlink(link));
  await h.runtime.record(owner, lower, 'remove', () => h.runtime.record(owner, upper, 'create', () => fs.rename(lower, upper)));
  await h.runtime.finish('session');
  expect(await h.runtime.apply('session', 'user', 'undo')).toEqual({ status: 'success', action: 'reapply' });
  expect((await fs.stat(executable)).mode & 0o777).toBe(0o755);
  expect(await fs.readlink(link)).toBe('run.sh');
  expect(await fs.readdir(h.directory)).toContain('lower.txt');
  expect(await fs.readdir(h.directory)).not.toContain('Lower.txt');
  expect(await h.runtime.apply('session', 'user', 'reapply')).toEqual({ status: 'success', action: 'undo' });
  await expect(fs.lstat(link)).rejects.toHaveProperty('code', 'ENOENT');
  await expect(fs.lstat(executable)).rejects.toHaveProperty('code', 'ENOENT');
  expect(await fs.readdir(h.directory)).toContain('Lower.txt');
});
