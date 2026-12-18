import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, expect, it, vi } from 'vitest';
import { createAgentToolRuntime } from '../agent-tool/runtime.js';
import { resolveOpenCodeMcpContext } from '../opencode/mcp-context.js';
import plugin from './plugin.js';
import { createTurnDiffRuntime } from '../turn-diffs/runtime.js';
import { createConversationStorage } from '../agent-backends/conversation-storage.js';
import sharp from 'sharp';
import { createToolActivity } from '../agent-tool/activity.js';
import { createConversationRuntime } from '../agent-backends/conversation-runtime.js';

const cleanup = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function fixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'file-mcp-'));
  cleanup.push(() => fs.rm(directory, { recursive: true, force: true }));
  const approve = vi.fn(async () => {});
  let listener;
  let history = createConversationStorage(directory);
  cleanup.push(async () => history.close());
  const turnDiffs = createTurnDiffRuntime(directory, history, () => false);
  cleanup.push(() => turnDiffs.close());
  await turnDiffs.begin({ sessionID: 'session', turnID: 'user-1', directory });
  history.saveInfo({ id: 'message', sessionID: 'session', role: 'assistant', providerID: 'test', modelID: 'test', agent: 'build', time: { created: 1 } });
  const projection = createConversationRuntime(history);
  const activity = createToolActivity({ changed: async (id, call) => projection.tool(id, call, directory) });
  const runtime = createAgentToolRuntime({ resolveMcpContext: extra => {
    const context = resolveOpenCodeMcpContext(extra);
    if (context.sessionID !== 'session') return context;
    return { ...context, messageID: 'message', record: activity.record(context.sessionID, context.callID, { messageID: 'message', turnID: 'user-1' }) };
  }, crypto,
    turnDiffs,
    resolveSessionDirectory: async sessionID => sessionID === 'session' ? directory : null,
    getActivePort: () => listener.address().port,
    permissions: { session: async sessionID => {
      if (sessionID !== 'session') throw new Error('Session directory is unavailable');
      return { directory, projectDirectory: directory, assert: approve };
    } },
  });
  const app = express();
  runtime.registerRoutes(app, express);
  listener = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
  cleanup.push(async () => { await runtime.closeCommands(); await new Promise(resolve => listener.close(resolve)); });
  for (const [key, value] of Object.entries(runtime.createChildEnv())) vi.stubEnv(key, value);
  cleanup.push(() => vi.unstubAllEnvs());
  const transforms = [], removed = [], registered = new Map();
  let config;
  await plugin.setup({
    location: { directory, project: { directory } }, permission: { assert: approve },
    mcp: { transform: async run => run({ set: (name, value) => { config = { name, ...value }; } }) },
    tool: {
      transform: async run => transforms.push(run),
    },
  });
  const client = new Client({ name: 'file-test', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } });
  cleanup.push(async () => { await transport.terminateSession(); await client.close(); });
  await client.connect(transport);
  for (const tool of (await client.listTools()).tools) registered.set(`file_${tool.name}`, {
    execute: async (input, context) => {
      const result = await client.callTool({ name: tool.name, arguments: input, _meta: { 'ai.opencode/sessionID': context.sessionID } });
      if (result.isError) throw new Error(result.content.map(part => part.text).join('\n'));
      return { ...result, output: result.structuredContent };
    },
  });
  for (const transform of transforms) transform({ remove: name => removed.push(name), update: (name, change) => change(registered.get(name)) });
  const invoke = async (name, input) => {
    const result = await registered.get(`file_${name}`).execute(input, { sessionID: 'session', agent: 'build', messageID: 'message', id: crypto.randomUUID() });
    const part = history.message('session', 'message').parts.at(-1);
    return { ...result, metadata: part.state.metadata };
  };
  return { directory, client, invoke, approve, removed, registered, config, turnDiffs, history,
    reopen: () => { history.close(); history = createConversationStorage(directory); return history; } };
}

it('records the source lifecycle when a created file is moved', async () => {
  const f = await fixture();
  await f.invoke('write', { path: 'source.txt', content: 'one\n' });
  await f.invoke('patch', { patchText: '*** Update File: source.txt\n*** Move to: target.txt\n@@\n-one\n+two\n' });
  const record = f.history.diff('session', 'user-1');
  expect(record.entries.map(({ file, status }) => ({ file, status }))).toEqual([
    { file: 'source.txt', status: 'added' }, { file: 'target.txt', status: 'added' }, { file: 'source.txt', status: 'deleted' },
  ]);
});

it('retains creation and deletion as separate operations with merged edits and readable patches after reopen and fork', async () => {
  const f = await fixture();
  await f.invoke('write', { path: 'probe.txt', content: 'one\n' });
  await f.invoke('edit', { path: 'probe.txt', oldString: 'one', newString: 'two' });
  await f.invoke('edit', { path: 'probe.txt', oldString: 'two', newString: 'three' });
  await f.invoke('write', { path: 'other.txt', content: 'separate change\n' });
  const deleted = await f.invoke('patch', { patchText: '*** Delete File: probe.txt' });
  const record = f.history.diff('session', 'user-1');
  expect(record.entries.map(file => file.file)).toEqual(['probe.txt', 'other.txt', 'probe.txt']);
  expect(record.entries.filter(file => file.file === 'probe.txt').map(({ file, status, additions, deletions }) => ({ file, status, additions, deletions }))).toEqual([
    { file: 'probe.txt', status: 'added', additions: 1, deletions: 0 },
    { file: 'probe.txt', status: 'deleted', additions: 0, deletions: 1 },
  ]);
  expect(record.entries[0].patch).toContain('+three');
  expect(record.entries[0].patch).not.toContain('+one');
  expect(record.entries.find(file => file.status === 'deleted').patch).toContain('-three');
  expect(new Set(record.entries.map(operation => operation.entryID)).size).toBe(3);
  expect(deleted.output.openchamberTurnDiff).toBeUndefined();
  expect(deleted.metadata.openchamberTurnDiff).toEqual({ turnID: 'user-1', revision: record.revision });
  expect((await f.turnDiffs.read('session', 'user-1')).entries.every(entry => entry.patch === undefined)).toBe(true);
  await f.turnDiffs.finish('session');
  const reopened = f.reopen();
  expect(reopened.diff('session', 'user-1')).toEqual(record);
  reopened.copy('session', 'fork');
  reopened.remove('session');
  expect(reopened.diff('fork', 'user-1').entries).toEqual(record.entries);
});

it('uses net changes while present and leaves no operation for edits restored to their baseline', async () => {
  const f = await fixture();
  await fs.writeFile(path.join(f.directory, 'probe.txt'), 'one\n');
  await f.invoke('edit', { path: 'probe.txt', oldString: 'one', newString: 'two' });
  expect(f.history.diff('session', 'user-1').entries[0].patch).toContain('+two');
  await f.invoke('edit', { path: 'probe.txt', oldString: 'two', newString: 'one' });
  expect(await f.turnDiffs.read('session', 'user-1')).toMatchObject({ entries: [] });
  await f.turnDiffs.finish('session');
  await f.turnDiffs.begin({ sessionID: 'session', turnID: 'user-2', directory: f.directory });
  await f.invoke('patch', { patchText: '*** Delete File: probe.txt' });
  await f.invoke('write', { path: 'probe.txt', content: 'one\n' });
  const recreated = await f.turnDiffs.read('session', 'user-2');
  expect(recreated.entries.map(operation => operation.status)).toEqual(['deleted', 'added']);
});

it('retains a small patch for a one-line edit in a 10 MiB file', async () => {
  const f = await fixture();
  const content = 'unchanged\n'.repeat(600_000) + 'unique original line\n' + 'unchanged\n'.repeat(600_000);
  await fs.writeFile(path.join(f.directory, 'large.txt'), content);
  await f.invoke('edit', { path: 'large.txt', oldString: 'unique original line', newString: 'unique changed line' });
  const diff = f.history.diff('session', 'user-1').entries[0];
  expect(diff).toMatchObject({ additions: 1, deletions: 1 });
  expect(diff.patch).toContain('+unique changed line');
  expect(Buffer.byteLength(diff.patch)).toBeLessThan(2048);
});

it.each(['body', 'complete', 'begin-only', 'end-only'])('discovers shared file tools, preserves edit previews and applies %s patches with recorded file diffs', async format => {
  const f = await fixture();
  expect(f.config).toMatchObject({ name: 'file', codemode: false, oauth: false });
  expect(f.removed).toEqual(['read', 'write', 'edit', 'patch', 'glob', 'grep']);
  const tools = (await f.client.listTools()).tools;
  expect(tools.map(tool => tool.name)).toEqual(['write', 'edit', 'patch', 'view_image']);
  expect(tools.find(tool => tool.name === 'patch').inputSchema.properties.patchText.description).toContain('The tool supplies the outer');
  const created = await f.invoke('write', { path: 'src/code.txt', content: '\uFEFFbefore\r\nlast' });
  expect(created.metadata.files[0]).toMatchObject({ file: 'src/code.txt', status: 'added', additions: 2 });
  expect(created.metadata.openchamberTurnDiff).toMatchObject({ turnID: 'user-1', revision: 1 });
  await f.invoke('edit', { path: 'src/code.txt', oldString: 'before\nlast', newString: 'after\nlast' });
  expect(await fs.readFile(path.join(f.directory, 'src/code.txt'), 'utf8')).toBe('\uFEFFafter\r\nlast');
  const body = '*** Update File: src/code.txt\n*** Move to: moved.txt\n@@\n-after\n+patched\n last\n*** Add File: disposable\n+hello\n*** Delete File: disposable';
  const begin = format === 'complete' || format === 'begin-only' ? '*** Begin Patch\n' : '';
  const end = format === 'complete' || format === 'end-only' ? '\n*** End Patch' : '';
  const patched = await f.invoke('patch', { patchText: begin + body + end });
  expect(await fs.readFile(path.join(f.directory, 'moved.txt'), 'utf8')).toBe('\uFEFFpatched\nlast\n');
  await expect(fs.stat(path.join(f.directory, 'src/code.txt'))).rejects.toHaveProperty('code', 'ENOENT');
  await expect(fs.stat(path.join(f.directory, 'disposable'))).rejects.toHaveProperty('code', 'ENOENT');
  expect(patched.output.files[0].patch).toBeUndefined();
  expect(f.history.diff('session', 'user-1').entries.filter(entry => entry.file === 'disposable').map(entry => entry.status)).toEqual(['added', 'deleted']);
  expect(f.approve.mock.calls.at(-1)[0].metadata.files[0].patch).toContain('+patched');
  expect(f.approve.mock.calls.at(-1)[0]).toMatchObject({ action: 'edit', resources: ['src/code.txt', 'moved.txt', 'disposable'], metadata: { files: expect.any(Array) } });
  const large = 'x'.repeat(1024 * 1024);
  await f.invoke('write', { path: 'large.txt', content: large });
  expect(await fs.readFile(path.join(f.directory, 'large.txt'), 'utf8')).toBe(large);
});

it('preserves exact-match errors, replaceAll and permission refusal before writing', async () => {
  const f = await fixture();
  await f.invoke('write', { path: 'code.txt', content: 'same\nsame\n' });
  await expect(f.invoke('edit', { path: 'code.txt', oldString: 'same', newString: 'next' })).rejects.toThrow('Found 2 matches');
  await f.invoke('edit', { path: 'code.txt', oldString: 'same', newString: 'next', replaceAll: true });
  f.approve.mockRejectedValueOnce(new Error('Edit denied'));
  await expect(f.invoke('write', { path: 'code.txt', content: 'forbidden' })).rejects.toThrow('Edit denied');
  expect(await fs.readFile(path.join(f.directory, 'code.txt'), 'utf8')).toBe('next\nnext\n');
});

it('attaches decoded image bytes through MCP and reports corrupt images without media content', async () => {
  const f = await fixture();
  const pixels = { create: { width: 2, height: 2, channels: 3, background: '#ff0000' } };
  const image = await sharp(pixels).png().toBuffer();
  await fs.writeFile(path.join(f.directory, 'page.png'), image);
  const result = await f.invoke('view_image', { path: 'page.png' });
  expect(result.structuredContent).toEqual({ path: path.join(f.directory, 'page.png'), mime: 'image/png' });
  expect(result.content).toEqual([{ type: 'image', mimeType: 'image/png', data: image.toString('base64') }]);
  expect(f.approve).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'read', resources: ['page.png'] }), expect.any(AbortSignal));
  for (const format of ['jpeg', 'gif', 'webp']) {
    const bytes = await sharp(pixels).toFormat(format).toBuffer();
    await fs.writeFile(path.join(f.directory, `page.${format}`), bytes);
    const attached = await f.invoke('view_image', { path: `page.${format}` });
    expect(attached.content).toEqual([{ type: 'image', mimeType: `image/${format}`, data: bytes.toString('base64') }]);
  }
  const corrupt = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEklEQVR4nGP8z4AD/GckQhgAAP//AwB5AwH/7QAAAABJRU5ErkJggg==', 'base64');
  const wide = await sharp({ create: { ...pixels.create, width: 4096, height: 512 } }).png().toBuffer();
  await fs.writeFile(path.join(f.directory, 'wide.png'), wide);
  const resized = await f.invoke('view_image', { path: 'wide.png' });
  expect(await sharp(Buffer.from(resized.content[0].data, 'base64')).metadata()).toMatchObject({ width: 2048, height: 256 });
  await fs.writeFile(path.join(f.directory, 'corrupt.png'), corrupt);
  const failed = await f.client.callTool({ name: 'view_image', arguments: { path: 'corrupt.png' }, _meta: { 'ai.opencode/sessionID': 'session' } });
  expect(failed.isError).toBe(true);
  expect(failed.content).toEqual([{ type: 'text', text: expect.stringContaining('Cannot decode image') }]);
  expect((await f.invoke('view_image', { path: 'page.png' })).content).toEqual(result.content);
  await fs.writeFile(path.join(f.directory, 'text.txt'), 'text');
  await expect(f.invoke('view_image', { path: 'text.txt' })).rejects.toThrow('Expected a PNG');
  await expect(f.client.callTool({ name: 'write', arguments: { path: 'no.txt', content: '' }, _meta: { 'ai.opencode/sessionID': 'missing' } })).rejects.toThrow('Session directory is unavailable');
});
