import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { scriptRuntime } from './src/execution.js';
import { fetchExtension } from './src/fetch.js';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { listConversationSkills, registerSkillCatalogRoute } from '../agent-backends/skills.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { countText } from '@openchamber/sdk/conversations/o200k';
import { afterEach, expect, it, vi } from 'vitest';
import { Effect, Exit, Predicate, Schema, Scope, Stream } from 'effect';
import { materializeCodeModePlugin } from './runtime.js';
import { createAgentToolRuntime } from '../agent-tool/runtime.js';
import { TerminalManager } from '../agent-command/src/terminal-manager.js';
import { createTurnDiffRuntime } from '../turn-diffs/runtime.js';
import { createConversationStorage } from '../agent-backends/conversation-storage.js';
import { createApplicationSessions } from '../agent-backends/sessions.js';
import { createSessionMessages, messageOptions } from '../openchamber-control/session-messages.js';
import { createConversationRuntime } from '../agent-backends/conversation-runtime.js';
import { recentAntigravityContext } from '../agent-backends/antigravity-checkpoint.js';
import { openCodeCheckpoint } from '../agent-backends/opencode-checkpoint.js';
import { resolveOpenCodeMcpContext } from '../opencode/mcp-context.js';
import { shellMessageRecords } from '../opencode/message-shells.js';
import { toolHistory } from '../agent-backends/tool-history.js';
import { createToolPermissions } from '../agent-tool/permissions.js';
import { createOpenChamberControlService } from '../openchamber-control/service.js';
import { createSecretFiles } from '../openchamber-control/secret-request.js';
import { fileTools } from '../agent-file/contracts.js';
import { createToolActivity } from '../agent-tool/activity.js';

const cleanup = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllEnvs(); });

async function fixture({ pluginOptions, events = Stream.never, maxResultBytes, ...dependencies } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'code-mode-mcp-'));
  cleanup.push(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.symlink(new URL('../../../node_modules', import.meta.url), path.join(directory, 'node_modules'), 'dir');
  const permissions = [];
  const policy = createToolPermissions({ file: path.join(directory, 'permissions.json'),
    readPolicy: async () => ({ directory, projectDirectory: directory, rules: [{ action: '*', resource: '*', effect: 'allow' }, ...permissions] }), publish: () => {},
  });
  const history = createConversationStorage(directory);
  cleanup.push(async () => history.close());
  const turnDiffs = createTurnDiffRuntime(directory, history, () => false);
  cleanup.push(() => turnDiffs.close());
  await turnDiffs.begin({ sessionID: 'session', turnID: 'message', directory });
  let listener;
  const recorded = new Map();
  const live = [];
  const conversation = createConversationRuntime(history, events => live.push(...events));
  history.saveMessages([{ info: { id: 'message', sessionID: 'session', role: 'assistant', agent: 'build', providerID: 'test', modelID: 'test', time: { created: 1 } }, parts: [] }]);
  const activity = createToolActivity({ allocateOutput: history.outputs.allocate, changed: async (_sessionID, call) => {
    conversation.tool(_sessionID, call, directory);
    const fetch = call.metadata?.fetchCall;
    if (fetch) recorded.set(call.id + ':' + fetch.id, structuredClone(fetch));
    recorded.set(call.id, structuredClone(call));
  } });
  const runtime = createAgentToolRuntime({ resolveMcpContext: extra => {
    const context = resolveOpenCodeMcpContext(extra);
    return { ...context, maxResultBytes, messageID: 'message', patchDrafts: history.patchDrafts,
      record: activity.record(context.sessionID, context.callID, { messageID: 'message' }, extra) };
  }, crypto,
    resolveSessionDirectory: async () => directory, getActivePort: () => listener.address().port, permissions: policy,
    turnDiffs, sessionMemory: history.memory,
    ...dependencies,
  });
  const app = express();
  const skillDirectories = [];
  registerSkillCatalogRoute(app, express, { authorize: runtime.authorizeRequest, listSkills: directory => listConversationSkills(directory, skillDirectories) });
  if (pluginOptions) runtime.configureTools(pluginOptions);
  app.get('/page', (_req, res) => res.send('FETCH_BODY'));
  runtime.registerRoutes(app, express);
  listener = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
  cleanup.push(async () => { await runtime.closeCommands(); await new Promise(resolve => listener.close(resolve)); });
  for (const [key, value] of Object.entries(runtime.createChildEnv())) vi.stubEnv(key, value);
  const client = new Client({ name: 'code-test', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL('/api/openchamber/code-mode/mcp', process.env.OPENCHAMBER_AGENT_TOOL_URL), {
    requestInit: { headers: { authorization: 'Bearer ' + process.env.OPENCHAMBER_AGENT_TOOL_TOKEN } },
  });
  await client.connect(transport);
  cleanup.push(async () => { await transport.terminateSession(); await client.close(); });
  const tools = new Map((await client.listTools()).tools.map(tool => [`openchamber_${tool.name}`, { ...tool, id: `openchamber_${tool.name}`, input: tool.inputSchema, output: tool.outputSchema, options: { namespace: 'openchamber', codemode: false } }]));
  for (const tool of fileTools) tools.set(`file_${tool.name}`, { ...tool, id: `file_${tool.name}`, input: tool.inputSchema, output: tool.outputSchema, options: { namespace: 'file', codemode: false } });
  tools.set('native_probe', { id: 'native_probe', name: 'native_probe', input: Schema.Struct({}), options: { codemode: true }, execute: () => Effect.succeed({ content: 'NATIVE' }) });
  const sessionHooks = new Map(), toolHooks = new Map(), skills = [];
  const ctx = {
    location: { directory },
    mcp: { transform: run => Effect.sync(() => run({ set: (name, config) => { expect(name).toBe('openchamber'); expect(config.url).toContain('/code-mode/mcp'); } })) },
    skill: { list: () => Effect.succeed({ data: skills }) },
    event: { subscribe: () => events },
    tool: {
      transform: run => Effect.sync(() => run({ list: () => [...tools.values()], update: (id, change) => change(tools.get(id)) })),
      hook: (name, run) => Effect.sync(() => toolHooks.set(name, event => Effect.runPromise(run(event)))),
    },
    agent: { get: () => Effect.succeed({ data: { permissions: [{ action: '*', resource: '*', effect: 'allow' }] } }) },
    session: { get: () => Effect.succeed({ permissions }), hook: (name, run) => Effect.sync(() => { sessionHooks.set(name, event => Effect.runPromise(run(event))); }) },
  };
  const materialized = await materializeCodeModePlugin(directory);
  const { default: plugin } = await import(pathToFileURL(path.join(materialized, 'index.js')).href);
  const scope = await Effect.runPromise(Scope.make());
  cleanup.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  await Effect.runPromise(plugin.effect(ctx).pipe(Effect.provideService(Scope.Scope, scope)));
  const progress = [];
  const invoke = (name, input, { sessionID = 'session', id = crypto.randomUUID(), signal } = {}) => Effect.runPromise(tools.get(name).execute(input, {
    sessionID, agent: 'build', messageID: 'message', id, progress: update => Effect.sync(() => progress.push(structuredClone(update))),
  }), { signal });
  const run = (code, sessionID = 'session') => invoke('openchamber_execute', { code }, { sessionID });
  const request = async (hook = 'context') => {
    const event = { sessionID: 'session', agent: 'build', tools: { execute: {}, openchamber_execute: {}, native_probe: {},
      openchamber_commands_exec_command: {}, openchamber_commands_write_stdin: {}, openchamber_commands_store: {},
      file_patch: {}, file_view_image: {}, browser_panel: {}, browser_click: {} }, messages: [],
      system: [{ type: 'text', text: 'OLD_CATALOG\nENVIRONMENT\nVIRTUAL_BODY', metadata: { experimental: { instructions: [{ key: 'core/codemode', text: 'OLD_CATALOG' }, { key: 'core/environment', text: 'ENVIRONMENT' }, { key: 'core/skill-guidance', text: 'VIRTUAL_BODY' }] } } }],
    };
    await sessionHooks.get(hook)(event);
    return event;
  };
  return { directory, client, tools, permissions, policy, skills, skillDirectories, request, toolHooks, run, invoke, sessionHooks, turnDiffs, progress, recorded, runtime, history, live, url: `http://127.0.0.1:${listener.address().port}/page` };
}

it('shows typed command and file signatures and keeps full schemas available inside execute', async () => {
  const contexts = [];
  const f = await fixture({ resolveMcpContext: request => { const context = resolveOpenCodeMcpContext(request); contexts.push(context); return context; } });
  const tool = (await f.client.listTools()).tools.find(tool => tool.name === 'execute');
  expect(tool.inputSchema).toMatchObject({ required: ['code'], properties: { code: { type: 'string' }, summary: { type: 'string' } } });
  const catalog = tool.inputSchema.properties.code.description;
  for (const name of ['openchamber_commands.exec_command', 'file.patch', 'browser.click', 'request.user_input_async']) expect(catalog).toContain(`tools.${name}`);
  expect(catalog).toContain('cmd: string');
  expect(catalog).toContain('tty?: boolean, // default false');
  expect(catalog).toContain('duration_ms: number, // int min 1 max 43200000');
  expect(catalog).toContain('type CommandResult = { status: "running" | "completed"');
  expect(catalog.match(/Promise<CommandResult>/g)).toHaveLength(2);
  expect(catalog).toContain('exit_code?: number | null');
  expect(catalog).toContain('value: Json');
  expect(catalog).toMatch(/stores: \{\s+key: string,\s+description\?: string,\s+bytes: number,[^}]+\}\[\]/);
  expect(catalog).not.toContain('"properties":');
  const command = await f.run('return ALL_TOOLS.find(t => t.name === "tools.openchamber_commands.exec_command");');
  expect(command.output.value).toMatchObject({
    inputSchema: { required: ['cmd'], properties: { tty: { default: false } } },
    outputSchema: { properties: { status: { enum: ['running', 'completed'] } } },
  });
  expect(catalog).toContain('tools.browser.panel');
  expect(catalog).not.toContain('browser_panel');
  expect(catalog).not.toContain('"required":["target"]');
  const click = await f.run('return ALL_TOOLS.find(t => t.name === "tools.browser.click");');
  expect(click.metadata).toEqual({ completedTools: 0, truncated: false });
  expect(click.output.value).toMatchObject({
    description: expect.stringContaining('tools.browser.panel'),
    inputSchema: { required: ['target'] },
    outputSchema: expect.any(Object),
  });
  const index = await f.run('return ALL_TOOLS.find(t => t.name === "tools.browser.network_request").inputSchema.properties.index;');
  expect(index.output.value.description).toContain('tools.browser.network_requests');
  const patch = fileTools.find(tool => tool.name === 'patch');
  expect(catalog).toContain(patch.description);
  expect(catalog).toContain('patchText?: string');
  expect(catalog).toContain('patch_file?: string');
  expect(catalog).toContain('replaceAll?: boolean');
  expect(f.tools.get('file_patch').input).toEqual(patch.inputSchema);
  expect(catalog).not.toContain('native_probe');
  const event = await f.request();
  expect(event.tools).toEqual({ openchamber_execute: {}, native_probe: {} });
  expect(JSON.stringify(event.system)).toContain('ENVIRONMENT');
  expect(JSON.stringify(event.system)).not.toContain('OLD_CATALOG');
  expect(f.tools.get('native_probe').options.codemode).toBe(false);
  await f.invoke('file_write', { path: 'direct.txt', content: 'direct' }, { id: 'direct-call' });
  expect(contexts.at(-1)).toMatchObject({ sessionID: 'session', messageID: 'message', partID: 'direct-call', callID: 'direct-call' });
  const start = contexts.length;
  await f.run('return await tools.file.edit({path:"direct.txt",oldString:"direct",newString:"nested"});');
  expect(contexts[start]).toMatchObject({ messageID: 'message', partID: expect.any(String) });
  expect(contexts.at(-1)).toMatchObject({ messageID: 'message', partID: undefined });
  expect(await fs.readFile(path.join(f.directory, 'direct.txt'), 'utf8')).toBe('nested');
  f.runtime.configureTools({ includeWeb: false });
  expect((await f.run('return ALL_TOOLS.filter(t => t.name.startsWith("tools.browser."));')).output.value).toEqual([]);
  expect((await f.client.listTools()).tools.find(tool => tool.name === 'execute').inputSchema.properties.code.description).not.toContain('tools.browser.');
  expect((await f.run('return await tools.browser.snapshot({});')).output.ok).toBe(false);
});

it('reports script coordinates and the effects of calls before a failure', async () => {
  const f = await fixture();
  const syntax = await f.run('const x = ;');
  expect(syntax.output.head).toContain('ParseError');
  expect(syntax.output.head).toContain('(line 1, col 11)');
  expect(syntax.output.head).toContain('const x = ⟦^⟧;');
  expect((await f.run('const x = {')).output.head).toContain('(line 1, col 12)');

  const runtime = await f.run([
    'await tools.file.write({path:"saved.txt",content:"saved"});',
    'await tools.exec_command({cmd:"exit 7"});',
    'await tools.exec_command({cmd:"read line",yield_time_ms:250});',
    '\treturn ("中文", missing);',
  ].join('\n'));
  expect(runtime.output.head).toContain('ExecutionFailure');
  expect(runtime.output.head).toContain('(line 4, col 16)');
  expect(runtime.output.head).toContain('return ("中文", ⟦^⟧missing);');
  expect(runtime.output.head).toContain('file.write completed');
  expect(runtime.output.head).toContain('exec_command exit_code=7');
  expect(runtime.output.head).toMatch(/exec_command running session_id=\d+/);
  expect(await fs.readFile(path.join(f.directory, 'saved.txt'), 'utf8')).toBe('saved');

  const failed = await f.run('await store("x", 1); await load("x"); await store(12, 2);');
  expect(failed.output.head).toContain('[ToolFailure]');
  expect(failed.output.head).toContain('openchamber_commands.store completed; openchamber_commands.load completed; openchamber_commands.store failed');
  expect((await f.run('await load("x");')).output).toMatchObject({ ok: true, value: null });
});

it('edits and applies the failed patch draft in a single later Code Mode script', async () => {
  const f = await fixture();
  const failed = await f.run('return await tools.file.patch({patchText:"*** Add File: result.txt\\n+first\\ninvalid"});');
  expect(failed.output.ok).toBe(false);
  expect(failed.output.head).toContain('ToolFailure');
  expect(failed.output.head).toContain('file.patch failed');
  const draft = JSON.parse(/"patch_file":("(?:[^"\\]|\\.)*")/.exec(failed.output.head)[1]);
  expect(draft).toBeTruthy();
  const edit = `await tools.file.edit({path:${JSON.stringify(draft)},oldString:"invalid",newString:"+second"});`;
  const apply = `return await tools.file.patch({patch_file:${JSON.stringify(draft)}});`;
  for (const code of [apply, edit]) {
    expect((await f.run(code, 'other-session')).output.head).toContain('unavailable in this session');
  }
  const fixed = await f.run(edit + apply);
  expect(fixed.output.ok).toBe(true);
  expect(await fs.readFile(path.join(f.directory, 'result.txt'), 'utf8')).toBe('first\nsecond\n');
});

it('batches shell checks and keeps JSON across scripts without exposing intermediate output', async () => {
  const f = await fixture();
  const result = await f.run(`
    const checks = await Promise.allSettled(["printf a; printf b", "printf c"].map(cmd => tools.exec_command({cmd})));
    await store("checks", checks.map(item => item.value.output));
    return checks.map(item => item.value.exit_code);
  `);
  expect(result.output).toMatchObject({ ok: true, value: [0, 0] });
  expect(result.metadata.completedTools).toBe(3);
  expect((await f.run('return await load("checks");')).output.value).toEqual(['ab', 'c']);
});

it('runs shared MCP files and commands concurrently with structured output, progress and image attachments', async () => {
  const f = await fixture();
  const summary = '计算样本数量';
  const script = await f.invoke('openchamber_execute', { code: 'return 3;', summary });
  expect(script.output.value).toBe(3);
  expect(f.history.message('session', 'message').parts.find(part => part.tool === 'openchamber_execute').state.input.summary).toBe(summary);
  const result = await f.run('return await Promise.all([tools.file.write({path:"probe.txt",content:"MCP_BODY",toolSummary:"Write probe"}), tools.openchamber_commands.exec_command({cmd:"printf command-proof",yield_time_ms:1000,toolSummary:"Run probe"})]);');
  expect(result.output.ok).toBe(true);
  expect(result.output.value[1]).toMatchObject({ status: 'completed', output: 'command-proof', exit_code: 0 });
  expect(await fs.readFile(path.join(f.directory, 'probe.txt'), 'utf8')).toBe('MCP_BODY');
  expect(result.metadata).toEqual({ completedTools: 2, truncated: false });
  expect([...f.recorded.values()].filter(call => call.name === 'write' || call.name === 'exec_command').map(call => call.completed)).toEqual([expect.any(Number), expect.any(Number)]);
  expect((await f.run('return await tools.openchamber_commands.exec_command({cmd:"printf invalid",unknownArgument:true});')).output.ok).toBe(false);
  expect(f.progress.some(update => update.completedTools === 2)).toBe(true);
  expect((await f.turnDiffs.read('session', 'message')).entries).toMatchObject([{ file: 'probe.txt', status: 'added' }]);
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEUlEQVR4nGP4z8AARGDiPwMAHfAD/aAzCYkAAAAASUVORK5CYII=';
  await fs.writeFile(path.join(f.directory, 'image.png'), Buffer.from(image, 'base64'));
  const viewed = await f.run('return await tools.file.view_image({path:"image.png"});');
  expect(viewed.content).toContainEqual({ type: 'file', mime: 'image/png', uri: `data:image/png;base64,${image}` });
});

it('keeps command waits and pagination in memory without archiving script children', async () => {
  const f = await fixture();
  const command = 'printf "开始"; read line; printf "%s" "$line"; printf "结束"';
  const start = (await f.run(`return await tools.openchamber_commands.exec_command({cmd:${JSON.stringify(command)},yield_time_ms:250,login:false});`)).output.value;
  expect(start.status).toBe('running');
  expect(start.output).toBe('开始');
  expect(start).not.toHaveProperty('output_file');
  const middle = '中😀'.repeat(1200);
  const read = async args => (await f.run(`return await tools.write_stdin(${JSON.stringify({ session_id: start.session_id, ...args })});`)).output.value;
  const waits = vi.spyOn(TerminalManager.prototype, 'waitForOutput');
  try {
    const pending = read({ chars: '', yield_time_ms: 116000 });
    await expect.poll(() => waits.mock.calls.length).toBe(1);
    f.runtime.observeCommandEvent({ type: 'openchamber.session.input', properties: { sessionID: 'session' } });
    expect(await pending).toMatchObject({ status: 'running', session_id: start.session_id });
  } finally {
    waits.mockRestore();
  }
  const end = await read({ chars: middle + '\n', max_output_tokens: 4, yield_time_ms: 5000 });
  expect(end).toMatchObject({ status: 'completed', truncated: true });
  expect(end).not.toHaveProperty('output_file');
  const reread = await read({ offset: -1 });
  expect(reread.output).toBe('开始' + middle + '结束');
  expect(reread.truncated).toBe(false);
  for (const call of f.recorded.values()) {
    if (call.namespace === 'openchamber_commands') expect(call.metadata.toolOutput).toBeUndefined();
  }
  const direct = new Client({ name: 'direct-wait', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL('/api/openchamber/command-tool/mcp', f.url), {
    requestInit: { headers: { authorization: 'Bearer ' + process.env.OPENCHAMBER_AGENT_TOOL_TOKEN } },
  });
  await direct.connect(transport);
  cleanup.push(async () => { await transport.terminateSession(); await direct.close(); });
  const wait = await direct.callTool({
    name: 'write_stdin', arguments: { session_id: start.session_id, offset: -1, max_output_tokens: 4 },
    _meta: { 'ai.opencode/sessionID': 'session' },
  });
  expect(wait.structuredContent.truncated).toBe(true);
  expect(await fs.readFile(wait.structuredContent.output_file, 'utf8')).toBe(reread.output);
});

it('keeps the return type in MCP text and structured content, including JSON-looking strings', async () => {
  const f = await fixture();
  const data = { text: 'a\n"b"', items: [false, 0, null] };
  for (const value of [data, JSON.stringify(data), null, '']) {
    const result = await f.run(`console.log("done"); return ${JSON.stringify(value)};`);
    expect(result.output).toMatchObject({ ok: true, value, notes: 'Logs:\ndone', truncated: false });
    expect(result.output).not.toHaveProperty('head');
    expect(JSON.parse(result.content[0].text)).toEqual(result.output);
  }
  const small = await f.invoke('openchamber_execute', { code: 'return {name:"example"};', max_output_tokens: 1 });
  expect(small.output).toMatchObject({ truncated: true, head: '{"', tail: '"}' });
});

it('lets JS parse long single-line JSON before applying the model preview budget', async () => {
  const f = await fixture();
  await fs.writeFile(path.join(f.directory, 'large.json'), JSON.stringify({ value: '中'.repeat(1100000) }));
  const result = await f.run('const r = await tools.openchamber_commands.exec_command({cmd:"cat large.json"}); return [r.truncated, JSON.parse(r.output).value.length];');
  expect(result.output).toMatchObject({ ok: true, value: [false, 1100000], omitted_bytes: 0, truncated: false, output_file: expect.any(String) });
  const child = parts => parts.find(part => part.tool === 'openchamber_commands_exec_command');
  const full = child(f.history.message('session', 'message').parts);
  expect(full.state.input.cmd).toBe('cat large.json');
  expect(full.state.output).toMatch(/^\{"value":"中+\n\.\.\. output truncated for history \.\.\.\n中+"\}$/);
  expect(Buffer.byteLength(full.state.output)).toBeLessThanOrEqual(65536);
  expect(Buffer.byteLength(full.state.output)).toBeGreaterThan(65530);
  expect(full.state.metadata.toolOutput).toBeUndefined();
  expect(toolHistory(full)).toMatchObject({ status: 'success', exit_code: 0, preview: expect.any(String) });
  const live = f.live.filter(event => event.properties.part?.id === full.id).at(-1).properties.part;
  const page = f.history.messages('session', { partShells: true });
  const detailed = f.history.messages('session', {});
  expect(child(detailed.items[0].parts).state.output).toBe(full.state.output);
  for (const part of [live, child(page.items[0].parts), child(shellMessageRecords(detailed.items)[0].parts)]) {
    expect(part.state.output).toBe('');
    expect(part.state.metadata.openchamberContentShell.chars).toBe(full.state.output.length);
  }
  const { text: oc } = await openCodeCheckpoint({ messages: async () => detailed }, f.history.outputs, 'session', 'message', 0);
  const agy = f.history.session('session', db => recentAntigravityContext(db, 'session', f.history.outputs));
  for (const text of [oc, agy]) {
    const calls = Array.from(text.matchAll(/^\{"tool":"([^"]+)"/gm), match => match[1]);
    expect(calls).toEqual(['openchamber_execute']);
  }
  const files = await fs.readdir(f.history.outputs.root, { recursive: true });
  expect(files.filter(file => file.endsWith('.input.json'))).toHaveLength(1);
  expect(files.filter(file => file.endsWith('.output.txt'))).toHaveLength(1);
  const nested = await f.run(`return Array.from({length: 100}, (_, i) => ({
    output: JSON.stringify({ a: "A ".repeat(40), failed: i === 50, b: "B ".repeat(40) })
  }));`);
  const rows = nested.output.value;
  expect(rows).toHaveLength(100);
  expect(JSON.parse(rows[50].output).failed).toBe(true);
});

it('keeps child command outcomes and user attachments in compact history and expands children on request', async () => {
  const f = await fixture();
  const owner = { sessionID: 'session', messageID: 'request' };
  f.history.saveMessages([{
    info: { id: 'request', sessionID: 'session', role: 'user', time: { created: 0 } },
    parts: [
      { ...owner, id: 'image', type: 'file', filename: 'img.png', mime: 'image/png', url: 'data:image/png;base64,YQ==' },
      { ...owner, id: 'doc', type: 'file', filename: 'file.txt', mime: 'text/plain', url: 'file:///tmp/file.txt' },
    ],
  }]);
  await f.run(`await tools.exec_command({cmd:"exit 7"});
    await tools.exec_command({cmd:"read line",yield_time_ms:250}); return "done";`);
  const api = {
    messages: async (id, options) => f.history.messages(id, options),
    toolFiles: f.history.outputs.references, attachment: f.history.outputs.attachment,
  };
  const read = createSessionMessages(createApplicationSessions({ registry: { forSession: () => ({ conversations: () => api }) } }));
  const expected = { tool: 'openchamber_execute', status: 'completed', childIssues: [
    { index: 1, status: 'failed', exit_code: 7 }, { index: 2, status: 'running', session_id: expect.any(String) },
  ] };
  const { text: oc } = await openCodeCheckpoint(api, f.history.outputs, 'session', 'message', 1);
  const agy = f.history.session('session', db => recentAntigravityContext(db, 'session', f.history.outputs));
  for (const text of [oc, agy]) {
    const calls = text.split(']]>')[0].split('\n').filter(line => line.startsWith('{"tool"')).map(line => JSON.parse(line));
    expect(calls).toMatchObject([expected]);
  }
  for (const finalOnly of [true, false]) {
    const { messages } = await read('session', messageOptions({ all: true, finalOnly }));
    expect(messages[0].attachments).toMatchObject([
      { filename: 'img.png', mime: 'image/png', path: expect.stringMatching(/\.png$/) },
      { filename: 'file.txt', mime: 'text/plain', path: '/tmp/file.txt' },
    ]);
    if (!finalOnly) expect(messages[1].parts).toMatchObject([expected]);
  }
  const expanded = await read('session', messageOptions({ all: true, finalOnly: false, includeNestedTools: true }));
  expect(expanded.messages[1].parts.filter(item => item.tool === 'exec_command')).toHaveLength(2);
});

it('caps the outer preview while allowing larger command budgets inside JS', async () => {
  const f = await fixture();
  const text = '"'.repeat(40000);
  await fs.writeFile(path.join(f.directory, 'large.txt'), text);
  const result = await f.invoke('openchamber_execute', {
    code: 'const r = await tools.openchamber_commands.exec_command({cmd:"cat large.txt",max_output_tokens:10000}); return r.output;',
    max_output_tokens: 10000,
  });
  expect(result.output).toMatchObject({ ok: true, truncated: true });
  const retained = result.output.head + result.output.tail;
  expect(retained.length).toBeLessThan(8192);
  expect(retained.length).toBeGreaterThan(7500);
  expect(result.output.omitted_bytes).toBe(text.length - retained.length);
  expect(result.metadata.truncated).toBe(true);
  expect(JSON.parse(result.content[0].text)).toEqual(result.output);
  expect(JSON.parse(await fs.readFile(result.output.output_file, 'utf8')).value).toBe(text);
});

it('keeps the recorded preview intact when AGY needs a shorter MCP response', async () => {
  const f = await fixture({ maxResultBytes: 10000 });
  const { output } = await f.run('await tools.openchamber_commands.store({key:"large",value:"x".repeat(40000)}); return (await tools.openchamber_commands.load({key:"large"})).value;');
  const call = [...f.recorded.values()].find(item => item.name === 'execute');
  expect(output.openchamberPreview).toEqual({ messageID: 'message', callID: call.callID });
  expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(10000);
  expect(output.omitted_bytes + Buffer.byteLength(output.head + output.tail)).toBe(40000);
  expect(call.result.structuredContent).toMatchObject({ omitted_bytes: 40000 - 16384, output_file: output.output_file });
  expect(call.result.structuredContent).not.toHaveProperty('openchamberPreview');

  const complete = await f.run('return {text:"中".repeat(4000)};');
  const original = [...f.recorded.values()].find(item => item.callID === complete.output.openchamberPreview.callID);
  expect(original.result.structuredContent).toMatchObject({ value: { text: '中'.repeat(4000) }, truncated: false });
  expect(complete.output.value.text).toContain('…[cut]…');
  expect(Buffer.byteLength(complete.content[0].text)).toBeLessThanOrEqual(10000);

  const batch = await f.run(`return [0, 1, 0, 0].map((exit_code, i) => ({
    name: "job_" + i, output: "start" + '日志"compilation succeeded"\\n'.repeat(4100) + "end", exit_code
  }));`);
  const stored = [...f.recorded.values()].find(item => item.callID === batch.output.openchamberPreview.callID);
  const full = JSON.parse(await fs.readFile(batch.output.output_file, 'utf8')).value;
  expect(full[1].output).toBe('start' + '日志"compilation succeeded"\n'.repeat(4100) + 'end');
  expect(Buffer.byteLength(JSON.stringify(stored.result.structuredContent))).toBeGreaterThan(10000);
  expect(Buffer.byteLength(batch.content[0].text)).toBeLessThanOrEqual(10000);
  for (const preview of [stored.result.structuredContent, batch.output]) {
    expect(preview.truncated).toBe(true);
    expect(preview).not.toHaveProperty('head');
    expect(Buffer.byteLength(JSON.stringify(preview.value))).toBeLessThanOrEqual(16384);
    expect(preview.omitted_bytes + Buffer.byteLength(JSON.stringify(preview.value))).toBe(Buffer.byteLength(JSON.stringify(full)));
    const jobs = preview.value;
    expect(jobs.map(job => job.exit_code)).toEqual([0, 1, 0, 0]);
    expect(jobs.every(job => job.output.startsWith('start') && job.output.endsWith('end'))).toBe(true);
  }
  const large = await f.run('return Array.from({length: 30000}, (_, i) => i);');
  const items = large.output.value;
  const gap = items.find(Predicate.isString);
  expect(gap).toBe(`[${30000 - (items.length - 1)} items omitted]`);
});

it('bounds model output and preserves the complete structured result in a readable file', async () => {
  const f = await fixture();
  const result = await f.invoke('openchamber_execute', { code: 'return "x".repeat(1024 * 1024);', max_output_tokens: 256 });
  expect(result.output).toMatchObject({ ok: true, truncated: true, output_file: expect.any(String), head: 'x'.repeat(512), tail: 'x'.repeat(512), omitted_bytes: 1024 * 1023 });
  expect(JSON.stringify(result.output).length).toBeLessThan(1600);
  expect(JSON.parse(await fs.readFile(result.output.output_file, 'utf8')).value).toBe('x'.repeat(1024 * 1024));
  const file = result.output.output_file;
  expect([...f.recorded.values()][0].metadata.toolOutput).toEqual({ output_file: file, output_bytes: (await fs.stat(file)).size });
});

it('budgets escaped script text including the fallback path when the archive is unavailable', async () => {
  const f = await fixture({ resolveMcpContext: request => ({ ...resolveOpenCodeMcpContext(request), maxResultBytes: 10000 }) });
  const result = await f.run('return "\\n".repeat(10000);');
  expect(result.output).toMatchObject({ ok: true, truncated: true, output_file: expect.any(String) });
  expect(Buffer.byteLength(JSON.stringify(result.output))).toBeLessThanOrEqual(10000);
  expect(JSON.parse(await fs.readFile(result.output.output_file, 'utf8')).value).toBe('\n'.repeat(10000));
});

it('reports constant-size progress while nested services record their own results', async () => {
  const f = await fixture();
  await f.run('await tools.openchamber_commands.store({key:"sample",value:"x".repeat(4096)});');
  const sizes = [];
  for (const count of [20, 40]) {
    f.progress.length = 0;
    const result = await f.run(`for (let i = 0; i < ${count}; i++) await tools.openchamber_commands.load({key:"sample"}); return 1;`);
    expect(result.output.value).toBe(1);
    expect(result.metadata).toEqual({ completedTools: count, truncated: false });
    expect(f.progress).toHaveLength(count);
    sizes.push(f.progress.reduce((sum, value) => sum + Buffer.byteLength(JSON.stringify(value)), 0));
  }
  expect(sizes[1]).toBeLessThan(sizes[0] * 2.2);
});

it('keeps control script-only and preserves session identity and permissions', async () => {
  const executeAction = vi.fn(async action => ({ action }));
  const f = await fixture({ executeAction });
  f.runtime.configureTools({ includeControl: true, includeSchedule: true, includeTerminal: true });
  const tools = (await f.client.listTools()).tools;
  const catalog = tools.find(tool => tool.name === 'execute').inputSchema.properties.code.description;
  for (const name of ['control', 'schedule', 'terminal']) {
    expect(tools.some(tool => tool.name === name)).toBe(name !== 'control');
    expect(catalog).toContain(`tools.openchamber.${name}`);
  }
  expect(catalog).toContain('session.messages');
  expect(catalog).toContain('session.search');
  expect(catalog).not.toContain('maxOutputCharsPerItem');
  const control = await f.run('return ALL_TOOLS.find(t => t.name === "tools.openchamber.control").inputSchema;');
  expect(control.output.truncated).toBe(false);
  expect(control.output.value.properties.action.enum).toContain('session.search');
  expect(control.output.value.properties.parameters.properties).toHaveProperty('maxOutputCharsPerItem');
  expect(control.output.value.properties.parameters.properties).toHaveProperty('includeNestedTools');
  const result = await f.run('return await Promise.allSettled([tools.openchamber.control({action:"session.list"}), tools.openchamber.schedule({action:"list"}), tools.openchamber.terminal({action:"list"})]);');
  expect(result.output.value.map(value => value.value.action)).toEqual(['session.list', 'schedule.list', 'terminal.list']);
  for (const [, , directory, options] of executeAction.mock.calls) {
    expect(directory).toBe(f.directory);
    expect(options).toMatchObject({ contextSessionId: 'session', contextCallId: expect.any(String), signal: expect.any(AbortSignal) });
  }
  expect(result.metadata).toEqual({ completedTools: 3, truncated: false });
  expect([...f.recorded.values()].filter(call => ['control', 'schedule', 'terminal'].includes(call.name)).map(call => call.metadata.openchamber.action)).toEqual(['session.list', 'schedule.list', 'terminal.list']);
  executeAction.mockRejectedValueOnce(new Error('User message 2 not found'));
  await f.run('await tools.openchamber.control({action:"session.messages", parameters:{messageNumber:2}}); return true;');
  const context = f.history.session('session', db => recentAntigravityContext(db, 'session', f.history.outputs));
  const last = context.split('\n').findLast(line => line.startsWith('{"tool"'));
  expect(JSON.parse(last)).toMatchObject({ status: 'completed', childIssues: [{ tool: 'openchamber_control', status: 'failed' }] });
  f.permissions.push({ action: 'openchamber', resource: '*', effect: 'deny' });
  expect((await f.run('return ALL_TOOLS.some(t => t.name === "tools.openchamber.control");')).output.value).toBe(false);
  const count = executeAction.mock.calls.length;
  expect((await f.run('return await tools.openchamber.control({action:"session.list"});')).output.ok).toBe(false);
  await expect(f.client.callTool({ name: 'control', arguments: { action: 'session.list' }, _meta: { 'ai.opencode/sessionID': 'session' } })).rejects.toThrow('tools.openchamber.control');
  expect(executeAction).toHaveBeenCalledTimes(count);
});

it('keeps memory scoped to the calling session and leaves the legacy search helper unavailable', async () => {
  const f = await fixture();
  expect((await f.run('return await tools.openchamber_commands.store({key:"saved",value:{number:7}});')).output.ok).toBe(true);
  expect((await f.run('return await tools.openchamber_commands.load({key:"saved"});')).output.value).toEqual({ value: { number: 7 } });
  expect((await f.run('return (await load("saved")) === undefined;', 'other-session')).output).toMatchObject({ ok: true, value: true });
  const metadata = await f.run(`
    await store("notes", "你好", "sample");
    await store("empty", null);
    const empty = await load("empty");
    await load("notes");
    return [empty, await listStores()];
  `);
  expect(metadata.output.value).toEqual([null, [
    { key: 'notes', description: 'sample', bytes: 8 }, { key: 'empty', bytes: 4 }, { key: 'saved', bytes: 12 },
  ]]);
  expect((await f.run('return await listStores();', 'other-session')).output.value).toEqual([]);
  expect((await f.run('return await deleteStore("notes");', 'other-session')).output.value).toBe(false);
  expect((await f.run('return [await deleteStore("notes"), await deleteStore("notes"), (await load("notes")) === undefined];')).output.value).toEqual([true, false, true]);
  const reads = f.history.message('session', 'message').parts.filter(part => part.tool === 'openchamber_commands_load' && part.state.input.key === 'notes');
  expect(reads.map(part => part.state.metadata.storeDescription)).toEqual(['sample', undefined]);
  expect((await f.run('return {global:typeof search,tool:typeof tools.search};')).output.value).toEqual({ global: 'undefined', tool: 'undefined' });
  const unknown = await f.run('return await tools.openchamber_commands_exec_command({cmd:"pwd"});');
  expect(unknown.output.ok).toBe(false);
  expect(JSON.stringify(unknown)).not.toContain('Use search');
});

it('includes the 20 most recently used keys within both checkpoint budgets', async () => {
  const f = await fixture();
  const listed = await f.run(`
    for (let i = 0; i < 21; i++) await store("item" + i, "payload".repeat(32), "note " + i);
    await load("item0");
    return await listStores();
  `);
  const all = listed.output.value;
  expect(all).toHaveLength(21);
  const stores = await f.runtime.recentStores('session');
  expect(stores).toEqual(all.slice(0, 20));
  expect(stores.map(entry => entry.key)).toEqual(['item0', ...Array.from({ length: 19 }, (_, i) => 'item' + (20 - i))]);
  const { text: oc } = await openCodeCheckpoint({ messages: async () => f.history.messages('session', {}) }, f.history.outputs, 'session', 'message', 0, stores);
  const agy = f.history.session('session', db => recentAntigravityContext(db, 'session', f.history.outputs, undefined, stores));
  for (const text of [oc, agy]) {
    const block = text.split('<stored-values>\n')[1].split('\n</stored-values>')[0];
    expect(block.split('\n').map(line => JSON.parse(line))).toEqual(stores);
    expect(block).not.toContain('payload');
  }
  await f.run('await store("large", 1, "<".repeat(30000)); return true;');
  const large = await f.runtime.recentStores('session');
  expect(large[0].description).toHaveLength(30000);
  const user = { sessionID: 'session', id: 'question', role: 'user', time: { created: 2 } };
  f.history.saveMessages([{ info: user, parts: [{ id: 'text', sessionID: user.sessionID, messageID: user.id, type: 'text', text: 'keep this question' }] }]);
  const { text: page } = await openCodeCheckpoint({ messages: async () => f.history.messages('session', {}) }, f.history.outputs, 'session', 'question', 1, large);
  const history = f.history.session('session', db => recentAntigravityContext(db, 'session', f.history.outputs, undefined, large));
  for (const text of [page, history]) {
    expect(countText(text)).toBeLessThanOrEqual(40_000);
    expect(text).toContain('keep this question');
    expect(text).toContain('"descriptionOmitted":true');
  }
  f.permissions.push({ action: 'openchamber_commands_load', resource: '*', effect: 'deny' });
  expect(await f.runtime.recentStores('session')).toEqual([]);
  expect((await f.run('return await listStores();')).output.ok).toBe(false);
  f.permissions.push({ action: 'openchamber_commands_store', resource: '*', effect: 'deny' });
  expect((await f.run('return await deleteStore("item0");')).output.ok).toBe(false);
});

it('enforces shared permissions and schema constraints and preserves fetch', async () => {
  const f = await fixture();
  expect((await f.run(`return await (await fetch(${JSON.stringify(f.url)})).text();`)).output.value).toBe('FETCH_BODY');
  expect((await f.run(`return (await fetch(${JSON.stringify(f.url)})).status;`)).output.value).toBe(200);
  const requests = [...f.recorded.values()].filter(call => call.tool === 'fetch');
  expect(requests).toHaveLength(2);
  const fetchParts = f.history.message('session', 'message').parts.filter(part => part.tool === 'webfetch');
  expect(fetchParts).toHaveLength(2);
  for (const part of fetchParts) {
    expect(part.state.output).toBe('FETCH_BODY');
    expect(part.state.metadata.codeModeParent).toBeTruthy();
    expect(f.history.outputs.archive(part)).toBeUndefined();
  }
  for (const call of requests) {
    expect(call.output).toBe('FETCH_BODY');
    expect(call.toolOutput).toBeUndefined();
  }
  expect((await f.run('return await tools.file.write({path:"missing-content"});')).output.ok).toBe(false);
  f.permissions.push({ action: 'edit', resource: '*', effect: 'deny' });
  expect((await f.run('return await tools.file.write({path:"denied",content:"x"});')).output.ok).toBe(false);
  await expect(fs.stat(path.join(f.directory, 'denied'))).rejects.toHaveProperty('code', 'ENOENT');
  f.permissions.push({ action: 'edit', resource: 'allowed', effect: 'allow' });
  expect((await f.run('return await tools.file.write({path:"allowed",content:"x"});')).output.ok).toBe(true);
  expect((await f.run('return await tools.file.write({path:"denied",content:"x"});')).output.ok).toBe(false);
  f.permissions.push({ action: 'shell', resource: '*', effect: 'deny' }, { action: 'shell', resource: 'pwd', effect: 'allow' });
  expect((await f.run('return (await tools.exec_command({cmd:"pwd"})).exit_code;')).output.value).toBe(0);
  expect((await f.run('return await tools.exec_command({cmd:"ls"});')).output.ok).toBe(false);
  f.permissions.push({ action: 'webfetch', resource: '*', effect: 'deny' });
  expect((await f.run(`return await fetch(${JSON.stringify(f.url)});`)).output.ok).toBe(false);
});

it('lists file-backed skills with their paths on backend context hooks', async () => {
  const f = await fixture();
  const skillFile = path.join(f.directory, '.agents', 'skills', 'local', 'SKILL.md');
  await fs.mkdir(path.dirname(skillFile), { recursive: true });
  await fs.writeFile(skillFile, '---\nname: local\ndescription: LOCAL_DESCRIPTION\n---\nLOCAL_BODY');
  const managed = path.join(f.directory, 'managed-skills');
  const managedFile = path.join(managed, 'managed', 'SKILL.md');
  await fs.mkdir(path.dirname(managedFile), { recursive: true });
  await fs.writeFile(managedFile, '---\nname: managed\ndescription: MANAGED_DESCRIPTION\n---\nManaged body');
  f.skillDirectories.push(managed);
  f.skills.push({ id: 'virtual', name: 'Virtual', description: 'VIRTUAL_BODY', path: 'skill://virtual/SKILL.md', content: 'BODY' },
    { id: 'local', name: 'Local', description: 'LOCAL_DESCRIPTION', path: '/skills/local/SKILL.md', content: 'BODY' });
  for (const name of ['context', 'compaction', 'generate']) {
    const event = await f.request(name);
    expect(JSON.stringify(event.system)).not.toContain('VIRTUAL_BODY');
    expect(JSON.stringify(event.system)).toContain('LOCAL_DESCRIPTION');
    expect(JSON.stringify(event.system)).toContain(skillFile);
    expect(JSON.stringify(event.system)).toContain(managedFile);
    expect(JSON.stringify(event.system)).toContain('shell command');
  }
  const catalog = async () => {
    const response = await fetch(new URL('/api/openchamber/skills', f.url), {
      method: 'POST',
      headers: { authorization: 'Bearer ' + process.env.OPENCHAMBER_AGENT_TOOL_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ directory: f.directory, rules: [{ action: 'skill', resource: 'local', effect: 'deny' }] }),
    });
    return response.json();
  };
  const baseline = await catalog();
  expect(baseline.text).not.toContain('LOCAL_DESCRIPTION');
  expect(baseline.skills).toContainEqual({ name: 'managed', description: 'MANAGED_DESCRIPTION', path: managedFile });
  expect(baseline.skills.some(skill => skill.name === 'local')).toBe(false);
  await fs.writeFile(managedFile, '---\nname: managed\ndescription: NEW_DESCRIPTION\n---\nManaged body');
  expect((await catalog()).text).toContain('NEW_DESCRIPTION');
  for (const hook of ['context', 'compaction', 'generate']) {
    const part = { type: 'text', text: baseline.text, metadata: { experimental: { instructions: [
      { key: 'openchamber/skills', text: baseline.text },
    ] } } };
    await f.sessionHooks.get(hook)({ system: [part], tools: {}, messages: [] });
    expect(part.text).toBe(baseline.text);
  }
  await expect(f.toolHooks.get('execute.before')({ tool: 'skill', input: { id: 'virtual' } })).rejects.toThrow("Virtual skill 'virtual' is disabled");
  await expect(f.toolHooks.get('execute.before')({ tool: 'skill', input: { id: 'local' } })).resolves.toBeUndefined();
  expect((await fetch(new URL('/api/openchamber/skills', f.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ directory: f.directory, rules: [] }) })).status).toBe(401);
});

const createPageWaitSignals = () => {
  const calls = new Map();
  const forCall = (id) => {
    if (!calls.has(id)) calls.set(id, Promise.withResolvers());
    return calls.get(id);
  };
  return {
    onPageWaitChange: (change) => { if (change.type === 'waiting') forCall(change.callId).resolve(); },
    ready: (id) => forCall(id).promise,
  };
};

const createControlService = options => createOpenChamberControlService({
  buildOpenCodeUrl: () => 'http://127.0.0.1:4096/',
  getOpenCodeAuthHeaders: () => ({}),
  createClient: () => ({ session: {
    get: async ({ sessionID }) => ({ id: sessionID }),
    inbox: { list: async () => [] },
  } }),
  ...options,
});

it('keeps secret values out of MCP results and preserves card answers and cancellation', async () => {
  const waits = createPageWaitSignals();
  let service;
  const f = await fixture({ pluginOptions: { includeControl: false, includeWeb: false, includeMemory: false, includeSecret: true },
    executeAction: (...args) => service.execute(...args),
  });
  service = createControlService({ sessionService: { resolveDirectory: async () => f.directory },
    secretFiles: createSecretFiles({ directory: path.join(f.directory, 'secrets') }), onPageWaitChange: waits.onPageWaitChange,
  });
  const request = id => f.invoke('openchamber_secret', { action: 'request', parameters: { label: 'Test token', reason: 'Local fixture' } }, { id });
  const pending = request('file');
  await waits.ready('file');
  await service.answerSecret({ sessionId: 'session', callId: 'file', value: 'fixture-private-value' });
  const result = await pending;
  expect(result.metadata.openchamber).toMatchObject({ action: 'secret.request', ok: true, answer: { status: 'saved' } });
  expect(result.content).not.toContain('fixture-private-value');
  expect(await fs.readFile(result.output.data.answer.file, 'utf8')).toBe('fixture-private-value');

  const command = f.invoke('openchamber_secret', { action: 'secret.run', parameters: {
    program: process.execPath, args: ['-e', 'console.log(process.env.TOKEN)'], reason: 'Local fixture', inputs: [{ env: 'TOKEN', label: 'Test token' }],
  } }, { id: 'command' });
  await waits.ready('command');
  await service.answerSecret({ sessionId: 'session', callId: 'command', values: { TOKEN: 'fixture-private-value' } });
  const ran = await command;
  expect(ran.metadata.openchamber.answer).toMatchObject({ status: 'ran', exitCode: 0 });
  expect(ran.output.data.stdout).toBe('[secret:TOKEN]\n');
  expect(ran.content).not.toContain('fixture-private-value');

  const chat = request('chat');
  await waits.ready('chat');
  await f.sessionHooks.get('prompt')({ sessionID: 'session', messageID: 'chat', delivery: 'steer', metadata: { openchamberOrigin: 'user' } });
  expect((await chat).metadata.openchamber.answer).toEqual({ answered: false, reason: 'chat' });
  await vi.waitFor(() => expect(service.answerSecret({ sessionId: 'session', callId: 'chat', value: 'late' })).rejects.toMatchObject({ statusCode: 404 }));

  const stop = new AbortController();
  const stopped = f.invoke('openchamber_secret', { action: 'request', label: 'Test token', reason: 'Local fixture' }, { id: 'stop', signal: stop.signal });
  await waits.ready('stop');
  stop.abort();
  await expect(stopped).rejects.toThrow();
});

it('returns the answer a page waited for, or ends the wait when the user writes in the chat', async () => {
  const pageWaits = createPageWaitSignals();
  const service = createControlService({ sessionService: { resolveDirectory: async () => '/repo' }, onPageWaitChange: pageWaits.onPageWaitChange });
  const f = await fixture({ pluginOptions: { includeControl: false, includeWeb: false, includeMemory: false, includeRender: true },
    resolveSessionDirectory: async () => '/repo', executeAction: (...args) => service.execute(...args) });
  const ask = (id, awaitAnswer = true, signal) => f.invoke('openchamber_render',
    { action: 'render.page', parameters: { html: '<p>Pick</p>', title: 'Pick a layout', awaitAnswer } },
    { sessionID: 'ses_caller', id, signal });
  const hooks = { prompt: event => f.sessionHooks.get('prompt')(event) };

  const answered = ask('call_1');
  await vi.waitFor(() => service.answerPage({ sessionId: 'ses_caller', callId: 'call_1', summary: 'Layout B', data: { layout: 'b' } }));
  const result = await answered;
  expect(JSON.parse(result.content)).toMatchObject({ ok: true, data: { answer: { answered: true, summary: 'Layout B', data: { layout: 'b' } } } });
  expect(result.metadata.openchamber).toMatchObject({ ok: true, answer: { answered: true, summary: 'Layout B', data: { layout: 'b' } } });
  await ask('call_shown', false);

  const closed = ask('call_2');
  await pageWaits.ready('call_2');
  await hooks.prompt({ sessionID: 'ses_other', metadata: { openchamberOrigin: 'user' } });
  await hooks.prompt({ sessionID: 'ses_caller', metadata: { openchamberOrigin: 'user' } });
  const closedResult = await closed;
  expect(JSON.parse(closedResult.content)).toMatchObject({ ok: true, data: { answer: { answered: false, reason: 'chat' } } });
  expect(closedResult.output).toEqual(JSON.parse(closedResult.content));
  expect(closedResult.metadata.openchamber).toMatchObject({ ok: true, answer: { answered: false, reason: 'chat' } });
  // The server let go of the page too, so a late answer finds nothing.
  await vi.waitFor(() => expect(() => service.answerPage({ sessionId: 'ses_caller', callId: 'call_2', summary: 'B' }))
    .toThrow(expect.objectContaining({ statusCode: 404 })));

  // The user's Stop (OpenCode 2.3.0 aborts the signal the tool read) ends
  // the call as stopped; an ok:false envelope would read as a finished
  // call, and the chat would drop the page.
  const stop = new AbortController();
  const stopped = ask('call_3', true, stop.signal);
  await pageWaits.ready('call_3');
  stop.abort();
  await expect(stopped).rejects.toThrow();

});

it('keeps a page waiting through a prompt an agent sent or one queued for after the turn', async () => {
  const pageWaits = createPageWaitSignals();
  const service = createControlService({ sessionService: { resolveDirectory: async () => '/repo' }, onPageWaitChange: pageWaits.onPageWaitChange });
  const f = await fixture({ pluginOptions: { includeControl: false, includeWeb: false, includeMemory: false, includeRender: true },
    resolveSessionDirectory: async () => '/repo', executeAction: (...args) => service.execute(...args) });
  const ask = (id, awaitAnswer = true, signal) => f.invoke('openchamber_render',
    { action: 'render.page', parameters: { html: '<p>Pick</p>', title: 'Pick a layout', awaitAnswer } },
    { sessionID: 'ses_caller', id, signal });
  const hooks = { prompt: event => f.sessionHooks.get('prompt')(event) };

  const waiting = ask('call_1');
  await pageWaits.ready('call_1');
  // session.send records the sending session; its id may be any non-empty handle.
  await hooks.prompt({ sessionID: 'ses_caller', delivery: 'steer', metadata: { openchamber: { promptedBy: { sessionID: 'ses_helper', title: 'Build helper' } } } });
  await hooks.prompt({ sessionID: 'ses_caller', delivery: 'steer', metadata: { openchamber: { promptedBy: { sessionID: 'remote-host/opencode/session:ses_x' } } } });
  // OpenCode's own scheduler (experimental.schedules) steers its runs in with this marker.
  await hooks.prompt({ sessionID: 'ses_caller', delivery: 'steer', metadata: { schedule: { id: 'sch_1', run: 1, dueAt: 1, late: false } } });
  // The user's queued prompt is delivered after the turn, so it cannot follow the result.
  await hooks.prompt({ sessionID: 'ses_caller', messageID: 'msg_queued', delivery: 'queue', metadata: { openchamberOrigin: 'user' } });
  service.answerPage({ sessionId: 'ses_caller', callId: 'call_1', summary: 'Layout B' });
  expect(JSON.parse((await waiting).content)).toMatchObject({ data: { answer: { answered: true, summary: 'Layout B' } } });

  // Human input carries its origin independently of sender metadata.
  const closed = ask('call_2');
  await pageWaits.ready('call_2');
  await hooks.prompt({ sessionID: 'ses_caller', delivery: 'steer', metadata: { openchamberOrigin: 'user', openchamber: { promptedBy: { sessionID: ' ' } } } });
  expect(JSON.parse((await closed).content)).toMatchObject({ data: { answer: { answered: false, reason: 'chat' } } });

  // An invalid sender record leaves the explicit user origin authoritative.
  const plain = ask('call_3');
  await pageWaits.ready('call_3');
  await hooks.prompt({ sessionID: 'ses_caller', delivery: 'steer', metadata: { openchamberOrigin: 'user', openchamber: { promptedBy: 'remote-host/opencode/session:ses_x' } } });
  expect(JSON.parse((await plain).content)).toMatchObject({ data: { answer: { answered: false, reason: 'chat' } } });

});

  it.each([
    ['secret.request', { action: 'request', label: 'Token', reason: 'Deploy' }],
    ['secret.run', { action: 'run', program: 'wrangler', args: ['deploy'], reason: 'Deploy', inputs: [{ env: 'TOKEN', label: 'Token' }] }],
    ['secret.forget', { action: 'forget', saved: 'true' }],
  ])('keeps a %s card waiting through an agent or queued prompt, and ends it for the user', async (action, input) => {
    // OpenCode's event stream, fed by the test.
    const pushed = [];
    let wake = () => {};
    const emit = (type, data) => new Promise((resolve) => {
      pushed.push({ event: { type, data: { sessionID: 'ses_1', ...data } }, resolve });
      wake();
    });
    async function* events() {
      for (;;) {
        while (pushed.length > 0) {
          const next = pushed.shift();
          if (next.end) return;
          yield next.event;
          next.resolve();
        }
        await new Promise(resolve => { wake = resolve; });
      }
    }
    const releases = [];
    const requests = new Map();
    const f = await fixture({ pluginOptions: { includeControl: false, includeWeb: false, includeMemory: false, includeSecret: true },
      events: Stream.fromAsyncIterable(events(), error => error),
      executeAction: async (_action, _input, _directory, options) => new Promise((resolve, reject) => {
        releases.push(() => resolve({ answer: { answered: true } }));
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        const request = requests.get(options.contextCallId);
        request.signal = options.signal;
        request.resolve();
      }),
    });
    cleanup.push(() => { pushed.push({ end: true }); wake(); });
    const hooks = { prompt: event => f.sessionHooks.get('prompt')(event) };
    // A call's answer once it returns; `pending` while it waits.
    const pending = Symbol('pending');
    const call = (id, sessionID = 'ses_1') => {
      const box = { answer: pending };
      const request = Promise.withResolvers();
      requests.set(id, request);
      box.ready = request.promise;
      box.request = request;
      box.result = f.invoke('openchamber_secret', input, { sessionID, id })
        .then((result) => { box.answer = JSON.parse(result.content).data.answer; return box.answer; });
      return box;
    };
    const agent = { openchamber: { promptedBy: { sessionID: 'ses_helper' } } };

    try {
      const answered = call('call_1');
      await answered.ready;
      await hooks.prompt({ sessionID: 'ses_1', messageID: 'msg_a', delivery: 'steer', metadata: agent });
      await hooks.prompt({ sessionID: 'ses_1', messageID: 'msg_s', delivery: 'steer', metadata: { schedule: { id: 'sch_1' } } });
      await hooks.prompt({ sessionID: 'ses_1', messageID: 'msg_q', delivery: 'queue', metadata: { openchamberOrigin: 'user' } });
      expect(answered.request.signal.aborted).toBe(false);
      expect(answered.answer).toBe(pending);
      releases[0]();
      expect(await answered.result).toEqual({ answered: true });

      // Moving a queued prompt to steer runs no prompt hook: the inbox event ends the wait, for the user's prompt only.
      const promoted = call('call_2');
      await promoted.ready;
      await hooks.prompt({ sessionID: 'ses_1', messageID: 'msg_user', delivery: 'queue', metadata: { openchamberOrigin: 'user' } });
      await hooks.prompt({ sessionID: 'ses_1', messageID: 'msg_agent', delivery: 'queue', metadata: agent });
      await emit('session.inbox.delivery.changed', { inboxID: 'msg_agent', delivery: 'steer' });
      await emit('session.inbox.delivery.changed', { inboxID: 'msg_user', delivery: 'queue' });
      expect(promoted.request.signal.aborted).toBe(false);
      expect(promoted.answer).toBe(pending);
      await emit('session.inbox.delivery.changed', { inboxID: 'msg_user', delivery: 'steer' });
      expect(await promoted.result).toEqual({ answered: false, reason: 'chat' });

      const closed = call('call_3');
      await closed.ready;
      await hooks.prompt({ sessionID: 'ses_1', messageID: 'msg_now', delivery: 'steer', metadata: { openchamberOrigin: 'user' } });
      expect(await closed.result).toEqual({ answered: false, reason: 'chat' });

      // A steer the user sent before the card, moved to the queue and back once it waits, ends it too.
      await hooks.prompt({ sessionID: 'ses_1', messageID: 'msg_early', delivery: 'steer', metadata: { openchamberOrigin: 'user' } });
      await emit('session.inbox.delivery.changed', { inboxID: 'msg_early', delivery: 'queue' });
      const late = call('call_4');
      await late.ready;
      await emit('session.inbox.delivery.changed', { inboxID: 'msg_early', delivery: 'steer' });
      expect(await late.result).toEqual({ answered: false, reason: 'chat' });

      // A delivered prompt is forgotten, so a later event for its id ends nothing.
      await hooks.prompt({ sessionID: 'ses_1', messageID: 'msg_done', delivery: 'queue', metadata: { openchamberOrigin: 'user' } });
      await emit('session.inbox.delivered', { inboxID: 'msg_done' });
      const delivered = call('call_5');
      await delivered.ready;
      await emit('session.inbox.delivery.changed', { inboxID: 'msg_done', delivery: 'steer' });
      expect(delivered.request.signal.aborted).toBe(false);
      expect(delivered.answer).toBe(pending);
      releases.at(-1)();
      expect(await delivered.result).toEqual({ answered: true });

      // A deleted session's prompts are forgotten, another session's are kept.
      await hooks.prompt({ sessionID: 'ses_1', messageID: 'msg_gone', delivery: 'queue', metadata: { openchamberOrigin: 'user' } });
      await hooks.prompt({ sessionID: 'ses_2', messageID: 'msg_kept', delivery: 'queue', metadata: { openchamberOrigin: 'user' } });
      await emit('session.deleted', { sessionID: 'ses_1' });
      const forgotten = call('call_6');
      const kept = call('call_7', 'ses_2');
      await Promise.all([forgotten.ready, kept.ready]);
      await emit('session.inbox.delivery.changed', { inboxID: 'msg_gone', delivery: 'steer' });
      await emit('session.inbox.delivery.changed', { sessionID: 'ses_2', inboxID: 'msg_kept', delivery: 'steer' });
      expect(await kept.result).toEqual({ answered: false, reason: 'chat' });
      expect(forgotten.request.signal.aborted).toBe(false);
      expect(forgotten.answer).toBe(pending);
      releases.at(-2)();
      expect(await forgotten.result).toEqual({ answered: true });
    } finally { for (const release of releases) release(); }
  });


it('cancelling a Code Mode fetch closes its HTTP request', async () => {
  const received = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const server = createServer((_request, response) => {
    response.once('close', closed.resolve);
    received.resolve();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const signal = new AbortController();
  const runtime = scriptRuntime([], () => Effect.void, [fetchExtension(() => Effect.void, () => Effect.void)]);
  const running = Effect.runPromise(runtime.execute(`return await fetch('http://127.0.0.1:${server.address().port}/');`), { signal: signal.signal });
  const rejected = expect(running).rejects.toThrow();
  await received.promise;
  signal.abort();
  await rejected;
  await closed.promise;
});
