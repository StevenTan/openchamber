import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCodeModeMcpRuntime } from '../agent-code-mode/mcp.js';
import { createControlMcpRuntime, controlMcpPermission } from '../agent-tool/control-mcp.js';
import { createAgentBackendHost } from './host.js';
import { createMessageQueueRuntime } from '../message-queue/runtime.js';
import { injectedConversationPayload } from '@openchamber/sdk/conversations/stream';
import type { CallToolRequest } from '@modelcontextprotocol/sdk/types.js';
import type { Session } from '@openchamber/sdk/conversations/model';

test('ACP subagents communicate through MCP across active and idle turns', { timeout: 25000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'oc-agent-tree-'));
  const executable = path.join(directory, 'agy');
  await writeFile(executable, `#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(new URL('./antigravity.fixture.mjs', import.meta.url))}" "$@"\n`, { mode: 0o700 });
  const created: Session[] = [];
  const hub = { injectEvent({ payload }: { payload: unknown }) {
    const frame = injectedConversationPayload(payload);
    if (frame?.kind === 'events') for (const { event } of frame.events) {
      if (event.type === 'session.created') created.push(event.properties.info);
    }
  }, subscribeEvent: () => () => {}, subscribeStatus: () => () => {}, flushPending() {}, cursor: () => '', replayAfter: () => [] };
  const queue = createMessageQueueRuntime({ dataDir: directory, globalEventHub: hub, buildOpenCodeUrl: s => s, getOpenCodeAuthHeaders: () => ({}), deliver: async () => {} });
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  let maxDepth: number | undefined = 0;
  const host = createAgentBackendHost({ dataDir: directory, server: () => listener, tools: () => tools, queue, hub, publish() {}, initializeSession: async () => {}, readInstructions: async () => [], readSubagentMaxDepth: async () => maxDepth, onUserInput() {}, environment: () => process.env, openCodeClient() { throw Error('Unexpected backend'); } });
  const { agentToolRuntime: tools } = host.createTools({
    questionDataDir: directory, instanceDir: directory, isEnabled: () => true, isSessionArchived: async () => false,
    control: { execute: async () => { throw Error('Unexpected control'); }, resolveSessionDirectory: async () => directory },
    client() { throw Error('Unexpected OpenCode request'); },
    permissionOptions: { dataDir: directory, buildOpenCodeUrl: s => s, getOpenCodeAuthHeaders: () => ({}), globalEventHub: hub },
  });
  t.after(async () => { await host.close(); queue.stop(); listener.close(); await rm(directory, { recursive: true, force: true }); });
  await host.backend.configure({ binary: executable });
  const parent = await host.backend.create(directory, 'Parent');
  const sessionID = parent.id;
  const signal = AbortSignal.timeout(20000);
  const policy = { directory, projectDirectory: directory, denied: () => false, assert: async () => {} };
  const context = () => ({ sessionID, callID: 'test', signal });
  const permissions = { session: async () => policy };
  const control = createControlMcpRuntime(() => [], async () => { throw Error('Unexpected control'); }, context, () => () => {}, { type: 'object' }, permissions, host.toolOptions.collaborate);
  const runtime = createCodeModeMcpRuntime([{ namespace: 'openchamber', runtime: control, permission: controlMcpPermission }], context, permissions);
  const client = new Client({ name: 'test', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const server = await runtime.createServer();
  await server.connect(remote);
  await client.connect(local);
  t.after(async () => { await client.close(); await server.close(); });
  const call = async (name: string, args: NonNullable<CallToolRequest['params']['arguments']>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  };
  const assignment = { message: 'working', task_name: 'worker', fork_turns: 'none' as const };
  await assert.rejects(call('spawn_agent', assignment), /Subagent depth limit reached: 0/);
  maxDepth = undefined;
  const result = await call('spawn_agent', assignment);
  const target = z.object({ agent_id: z.string() }).parse(result).agent_id;
  assert.notEqual(target, sessionID);
  assert.deepEqual(created.filter(session => session.id === target).map(session => session.parentID), [sessionID]);
  const initial = (await host.backend.messages(target, { limit: 20 })).items.find(item => item.info.role === 'synthetic' && item.info.description === 'worker')?.info;
  assert.ok(initial?.role === 'synthetic');
  assert.match(initial.text, /You are the subagent at \/root\/worker\. Your parent agent is \/root\./);
  assert.match(initial.text, /reached the subagent depth limit/);
  assert.doesNotMatch(initial.text, /forked|permission to spawn/);
  await assert.rejects(host.toolOptions.collaborate(target, { name: 'spawn_agent', input: { ...assignment, fork_turns: 'all' } }, policy, signal), /Subagent depth limit reached: 1/);
  assert.ok(initial.text.endsWith('\n\nworking'));
  const children = await call('execute', { code: 'return await tools.openchamber.list_agents({path_prefix: "/root/worker"})' });
  assert.ok(JSON.stringify(children).includes(target));
  const firstReport = call('wait_agent', { timeout_ms: 10000 });
  await call('interrupt_agent', { target });
  assert.match(JSON.stringify(await firstReport), /interrupted/);
  await host.backend.wait(sessionID, signal);
  const turns = (await host.backend.get(target)).turns.length;
  const mail = ['Read this on your next turn.', 'Second line:\n"quoted"', 'Third message'];
  for (const message of mail) await call('send_message', { target, message });
  assert.equal((await host.backend.get(target)).turns.length, turns);
  assert.equal(host.backend.statuses()[target], undefined);
  await call('followup_task', { target: '/root/worker', message: 'done' });
  const report = await call('wait_agent', { timeout_ms: 10000 });
  assert.match(JSON.stringify(report), /succeeded/);
  const history = await host.backend.messages(target, { limit: 20 });
  assert.ok(history.items.some(item => item.info.role === 'synthetic' && item.info.text === 'done'));
  for (const text of mail) assert.ok(history.items.some(item => item.info.role === 'synthetic' && item.info.text === text));
  const expected = mail.map(text => 'Agent message: ' + JSON.stringify({ from: sessionID, text })).join('\n\n') + '\n\nCurrent input:\ndone';
  assert.ok(history.items.some(item => item.info.role === 'assistant' && item.parts.some(part => part.type === 'text' && part.text.trim() === expected)));
  await host.backend.wait(sessionID, signal);
  const reports = (await host.backend.messages(sessionID, { limit: 20 })).items.filter(item => item.info.role === 'synthetic' && item.info.metadata?.source === 'subagent');
  assert.deepEqual(reports.map(item => item.info.metadata?.state).sort(), ['cancelled', 'completed']);
  await host.backend.send(sessionID, { id: 'msg_parent_working', text: 'working', context: [], files: [] });
  await host.backend.abort(sessionID);
  await host.backend.wait(sessionID, signal);
  const parentMessageCount = (await host.backend.messages(sessionID, { limit: 50 })).items.length;
  await call('followup_task', { target, message: 'done' });
  assert.match(JSON.stringify(await call('wait_agent', { timeout_ms: 10000 })), /succeeded/);
  assert.equal((await host.backend.messages(sessionID, { limit: 50 })).items.length, parentMessageCount);
  const waiting = call('wait_agent', { timeout_ms: 10000 });
  await host.input.deliver(sessionID, directory, { type: 'prompt', prompt: { id: 'msg_steer', text: 'new input', files: [], agents: [], skills: [], context: [] } });
  assert.match(JSON.stringify(await waiting), /user_input/);
  await host.backend.wait(sessionID, signal);
});
