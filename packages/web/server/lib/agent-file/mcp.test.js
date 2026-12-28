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
async function fixture(messageID = 'message') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'file-mcp-'));
  cleanup.push(() => fs.rm(directory, { recursive: true, force: true }));
  const approve = vi.fn(async () => {});
  let listener;
  let history = createConversationStorage(directory);
  cleanup.push(async () => history.close());
  const turnDiffs = createTurnDiffRuntime(directory, history, () => false);
  cleanup.push(() => turnDiffs.close());
  await turnDiffs.begin({ sessionID: 'session', turnID: 'user-1', directory });
  history.saveInfo({ id: messageID, sessionID: 'session', role: 'assistant', providerID: 'test', modelID: 'test', agent: 'build', time: { created: 1 } });
  let projection = createConversationRuntime(history);
  const activity = createToolActivity({ changed: async (id, call) => projection.tool(id, call, directory) });
  const runtime = createAgentToolRuntime({ resolveMcpContext: extra => {
    const context = resolveOpenCodeMcpContext(extra);
    if (context.sessionID !== 'session') return context;
    return { ...context, messageID, patchDrafts: history.patchDrafts,
      record: activity.record(context.sessionID, context.callID, { messageID, turnID: 'user-1' }) };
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
    const result = await registered.get(`file_${name}`).execute(input, { sessionID: 'session', agent: 'build', messageID, id: crypto.randomUUID() });
    const part = history.message('session', messageID).parts.at(-1);
    return { ...result, metadata: part.state.metadata };
  };
  return { directory, client, invoke, approve, removed, registered, config, turnDiffs, history,
    reopen: () => { history.close(); history = createConversationStorage(directory); projection = createConversationRuntime(history); return history; } };
}

it('repairs one large patch draft across retries and reopens without recording the draft in turn diffs', async () => {
  const f = await fixture();
  const large = 'x'.repeat(48000);
  await fs.writeFile(path.join(f.directory, 'existing'), 'before\n');
  const fail = async input => {
    const result = await f.client.callTool({ name: 'patch', arguments: input, _meta: { 'ai.opencode/sessionID': 'session' } });
    expect(result.isError).toBe(true);
    return JSON.parse(result.content[0].text);
  };
  const patchText = '*** Add File: new\n+' + large + '\n*** Update File: existing\n@@\nwrong\n+after';
  const first = await fail({ patchText });
  expect(first).toMatchObject({ retryable: true, patch_file: expect.stringMatching(/\.patch$/), line: 5 });
  expect(JSON.stringify(first).length).toBeLessThan(1024);
  const { patch_file } = first;
  expect(await fs.readFile(patch_file, 'utf8')).toBe(patchText);
  const history = f.reopen();
  await f.invoke('edit', { path: patch_file, oldString: 'wrong', newString: '-old' });
  const second = await fail({ patch_file });
  expect(second).toMatchObject({ retryable: true, patch_file, line: 4, file: 'existing' });
  expect(second.actual_excerpt).toContain('1: before');
  await expect(fs.stat(path.join(f.directory, 'new'))).rejects.toHaveProperty('code', 'ENOENT');
  expect(history.diff('session', 'user-1').entries).toEqual([]);
  await f.invoke('edit', { path: patch_file, oldString: '-old', newString: '-before' });
  await f.invoke('patch', { patch_file });
  expect(await fs.readFile(path.join(f.directory, 'new'), 'utf8')).toBe(large + '\n');
  expect(await fs.readFile(path.join(f.directory, 'existing'), 'utf8')).toBe('after\n');
  expect(f.approve.mock.calls.at(-1)[0]).toMatchObject({ action: 'edit', resources: ['new', 'existing'] });
  expect(history.diff('session', 'user-1').entries.map(entry => entry.file).sort()).toEqual(['existing', 'new']);
  await expect(fs.stat(patch_file)).rejects.toHaveProperty('code', 'ENOENT');
  await expect(f.invoke('patch', { patch_file })).rejects.toThrow('unavailable');
});

it('rejects draft aliases and files substituted for a registered draft', async () => {
  const f = await fixture();
  const failed = await f.client.callTool({ name: 'patch', arguments: { patchText: 'broken' }, _meta: { 'ai.opencode/sessionID': 'session' } });
  const { patch_file } = failed.structuredContent;
  const alias = path.join(f.directory, 'alias');
  await fs.symlink(path.dirname(patch_file), alias, 'dir');
  await expect(f.invoke('edit', { path: path.join(alias, path.basename(patch_file)), oldString: 'broken', newString: 'other' })).rejects.toThrow('unavailable');
  expect(await fs.readFile(patch_file, 'utf8')).toBe('broken');
  const external = path.join(f.directory, 'external.patch');
  await fs.writeFile(external, '*** Add File: result\n+other');
  await fs.unlink(patch_file);
  await fs.symlink(external, patch_file);
  await expect(f.invoke('patch', { patch_file })).rejects.toThrow('Invalid patch draft');
  await expect(f.invoke('write', { path: patch_file, content: 'other' })).rejects.toThrow('Invalid patch draft');
  expect(await fs.readFile(external, 'utf8')).toContain('Add File');
});

it('keeps the draft editable after a blocked first write and prevents replay after partial application', async () => {
  const f = await fixture();
  const failed = await f.client.callTool({ name: 'patch', arguments: { patchText: 'broken' }, _meta: { 'ai.opencode/sessionID': 'session' } });
  const { patch_file } = failed.structuredContent;
  await fs.writeFile(path.join(f.directory, 'blocked'), 'file');
  await fs.writeFile(patch_file, '*** Add File: blocked/new\n+first');
  await expect(f.invoke('patch', { patch_file })).rejects.toThrow();
  await f.invoke('edit', { path: patch_file, oldString: 'blocked/new', newString: 'real\n+ok\n*** Add File: blocked/new' });
  await expect(f.invoke('patch', { patch_file })).rejects.toThrow('Completed before failure: real');
  expect(await fs.readFile(path.join(f.directory, 'real'), 'utf8')).toBe('ok\n');
  await expect(f.invoke('patch', { patch_file })).rejects.toThrow('unavailable');
});

it('keeps a draft private across forks, renames and session deletion', async () => {
  const f = await fixture();
  const failed = await f.client.callTool({ name: 'patch', arguments: { patchText: 'broken' }, _meta: { 'ai.opencode/sessionID': 'session' } });
  const { patch_file } = failed.structuredContent;
  f.history.copy('session', 'fork');
  expect(() => f.history.patchDrafts.read('fork', patch_file)).toThrow('unavailable');
  f.history.rename('session', 'renamed');
  expect(f.history.patchDrafts.read('renamed', patch_file)).toBe('broken');
  f.history.remove('fork');
  expect(await fs.readFile(patch_file, 'utf8')).toBe('broken');
  f.history.remove('renamed');
  await expect(fs.stat(patch_file)).rejects.toHaveProperty('code', 'ENOENT');
});

it('keeps the patch reusable when read permission for a context hint is denied', async () => {
  const f = await fixture();
  await fs.writeFile(path.join(f.directory, 'target'), 'actual context\nvalue\n');
  const patchText = '*** Update File: target\n@@ old context\n-value\n+next';
  f.approve.mockRejectedValueOnce(new Error('Read denied'));
  const failed = await f.client.callTool({ name: 'patch', arguments: { patchText }, _meta: { 'ai.opencode/sessionID': 'session' } });
  expect(f.approve.mock.calls[0][0].action).toBe('read');
  expect(JSON.stringify(failed)).not.toContain('actual context');
  const { patch_file } = failed.structuredContent;
  await fs.writeFile(patch_file, patchText.replace('old context', 'actual context'));
  await f.invoke('patch', { patch_file });
  expect(await fs.readFile(path.join(f.directory, 'target'), 'utf8')).toBe('actual context\nnext\n');
});

it('excludes staged moves from file hints and anchors end-of-file mismatches at the tail', async () => {
  const f = await fixture();
  await fs.writeFile(path.join(f.directory, 'original'), 'first\nprivate source line\n');
  const fail = async patchText => {
    const result = await f.client.callTool({ name: 'patch', arguments: { patchText }, _meta: { 'ai.opencode/sessionID': 'session' } });
    expect(result.structuredContent.retryable).toBe(true);
    return result.structuredContent;
  };
  const moved = await fail('*** Update File: original\n*** Move to: destination\n@@\n-first\n+after\n*** Update File: destination\n@@\n-missing\n+next');
  expect(moved.actual_excerpt).toBeUndefined();
  expect(f.approve).not.toHaveBeenCalled();
  await fs.writeFile(path.join(f.directory, 'multiple'), 'expected\n2\n3\n4\n5\n6\n7\n8\nactual tail\n');
  const eof = await fail('*** Update File: multiple\n@@\n-expected\n+next\n*** End of File');
  expect(eof.actual_excerpt).toContain('9: actual tail');
  expect(eof.actual_excerpt).not.toContain('1: expected');
});

it('repairs a trailing empty hunk using submitted line numbers and reports both sides of the move', async () => {
  const f = await fixture('client:1_assistant');
  await fs.writeFile(path.join(f.directory, 'old'), 'before\n');
  const patchText = ' \n*** Begin Patch\n*** Update File: old\n*** Move to: sub/new\n@@\n*** End Patch';
  const failed = await f.client.callTool({ name: 'patch', arguments: { patchText }, _meta: { 'ai.opencode/sessionID': 'session' } });
  expect(failed.structuredContent).toMatchObject({ line: 5, retryable: true });
  const { patch_file } = failed.structuredContent;
  await f.invoke('edit', { path: patch_file, oldString: '*** End Patch', newString: '-before\n+after\n*** End Patch' });
  const result = await f.invoke('patch', { patch_file });
  expect(result.metadata.files[0]).toMatchObject({ movedFrom: 'old', file: 'sub/new' });
  expect(await fs.readFile(path.join(f.directory, 'sub/new'), 'utf8')).toBe('after\n');
});

it('rechecks the corrected targets, draft contents and permissions before writing', async () => {
  const f = await fixture();
  const file = path.join(f.directory, 'target');
  await fs.writeFile(file, 'before\n');
  const patchText = '\r\n*** Begin Patch\r\n*** Update File: target\r\n@@\r\n-stale\r\n+done\r\n*** End Patch';
  const failed = await f.client.callTool({ name: 'patch', arguments: { patchText }, _meta: { 'ai.opencode/sessionID': 'session' } });
  expect(failed.structuredContent.line).toBe(4);
  const { patch_file } = failed.structuredContent;
  await expect(f.invoke('patch', { patch_file, patchText })).rejects.toThrow();
  await expect(f.invoke('patch', { patch_file: file })).rejects.toThrow('unavailable');
  await fs.writeFile(patch_file, patchText.replace('target', '../outside'));
  f.approve.mockImplementation(async ({ action }) => { if (action === 'external_directory') throw new Error('Directory denied'); });
  await expect(f.invoke('patch', { patch_file })).rejects.toThrow('Directory denied');
  await fs.writeFile(file, 'current\n');
  await fs.writeFile(patch_file, patchText.replace('-stale', '-current'));
  f.approve.mockImplementation(async ({ action }) => { if (action === 'edit') throw new Error('Edit denied'); });
  await expect(f.invoke('patch', { patch_file })).rejects.toThrow('Edit denied');
  expect(await fs.readFile(file, 'utf8')).toBe('current\n');
  f.approve.mockImplementation(async ({ action }) => { if (action === 'edit') await fs.writeFile(patch_file, patchText); });
  await expect(f.invoke('patch', { patch_file })).rejects.toThrow('changed');
  expect(await fs.readFile(file, 'utf8')).toBe('current\n');
  f.approve.mockReset();
  await fs.writeFile(patch_file, patchText.replace('-stale', '-current'));
  await f.invoke('patch', { patch_file });
  expect(await fs.readFile(file, 'utf8')).toBe('done\n');
});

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
