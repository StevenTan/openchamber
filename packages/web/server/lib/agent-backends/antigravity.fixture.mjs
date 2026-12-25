#!/usr/bin/env node
import { AgentSideConnection, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import { Readable, Writable } from 'node:stream';
import { createInterface } from 'node:readline';
import fs from 'node:fs/promises';
import { appendFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const geminiDir = process.argv[process.argv.indexOf(process.argv.includes('--gemini-dir') ? '--gemini-dir' : '--gemini_dir') + 1];
const appData = process.argv[process.argv.indexOf(process.argv.includes('--app-data-dir') ? '--app-data-dir' : '--app_data_dir') + 1];
const profile = path.dirname(path.resolve(geminiDir, appData));
mkdirSync(profile, { recursive: true });
const token = path.join(profile, 'antigravity-acp', 'antigravity-oauth-token');

function proto(fields) {
  const bytes = value => value < 128 ? [value] : [value % 128 + 128, ...bytes(Math.floor(value / 128))];
  return Buffer.concat(Object.entries(fields).flatMap(([key, value]) => {
    const data = Buffer.from(value);
    return [Buffer.from([...bytes(Number(key) * 8 + 2), ...bytes(data.length)]), data];
  }));
}

if (process.argv.includes('usage')) {
  const groups = [{ name: 'Gemini Models', buckets: [
    { id: 'weekly', window: 'weekly', remaining_fraction: 0.7, reset_time: '2026-12-14T00:00:00Z' },
    { id: '5h', window: '5h', remaining_fraction: 0.4 },
  ] }];
  process.stdout.write(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups } } }));
  process.exit(0);
}

if (process.argv.includes('--login')) {
  process.stdout.write('https://accounts.google.com/o/oauth2/v2/auth?state=fixture\n');
  for await (const code of createInterface({ input: process.stdin })) {
    if (code !== 'fixture-code') process.exit(1);
    await fs.writeFile(path.join(process.cwd(), 'login-environment.json'), JSON.stringify({ geminiHome: process.env.GEMINI_HOME, fileStorage: process.env.AGY_ACP_FORCE_FILE_STORAGE, ssh: process.env.SSH_CONNECTION }));
    await fs.mkdir(path.dirname(token), { recursive: true });
    await fs.writeFile(token, 'fixture');
    process.exit(0);
  }
  process.exit(1);
}

const model = value => [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: value, options: [{ value: 'fixture', name: 'Fixture' }, { value: 'second', name: 'Second' }] }];
const pending = new Map();
const selectedModels = new Map();
const inputGenerations = new Map();
let count = 0;
const sessions = new Map();
const record = (method, sessionId) => fs.appendFile(path.join(profile, 'lifecycle.jsonl'), `${JSON.stringify({ method, sessionId })}\n`);
const connection = new AgentSideConnection(client => ({
  initialize: async () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } }, authMethods: [] }),
  authenticate: async () => ({}),
  logout: async () => { await fs.unlink(token); return {}; },
  newSession: async input => {
    if (process.env.AGY_FIXTURE_REJECT_ACCOUNT === '1') throw new RequestError(-32000, 'Account access denied');
    const sessionId = `native-${++count}`;
    sessions.set(sessionId, input);
    await record('new', sessionId);
    return { sessionId, configOptions: model('fixture') };
  },
  loadSession: async input => { sessions.set(input.sessionId, input); await record('load', input.sessionId); return { configOptions: model('fixture') }; },
  resumeSession: async input => { sessions.set(input.sessionId, input); await record('resume', input.sessionId); return { configOptions: model('fixture') }; },
  setSessionConfigOption: async input => { selectedModels.set(input.sessionId, input.value); return { configOptions: model(input.value) }; },
  closeSession: async input => {
    if (existsSync(path.join(profile, 'fail-close'))) throw new RequestError(-32000, 'Worker close failed');
    await record('close', input.sessionId);
    sessions.delete(input.sessionId);
    return {};
  },
  cancel: async input => { pending.get(input.sessionId)?.({ stopReason: 'cancelled' }); pending.delete(input.sessionId); },
  prompt: async input => {
    appendFileSync(path.join(profile, 'prompts.jsonl'), JSON.stringify({ prompt: input.prompt, system: sessions.get(input.sessionId)?._meta?.antigravity?.systemPrompt?.append }) + '\n');
    const command = input.prompt.filter(part => part.type === 'text').at(-1)?.text;
    const readServers = async () => {
      if (sessions.get(input.sessionId).mcpServers.length) throw new Error('Unexpected dynamic MCP registration');
      return JSON.parse(await fs.readFile(path.join(geminiDir, 'config', 'mcp_config.json'), 'utf8')).mcpServers;
    };
    const usagePath = path.join(profile, 'antigravity-acp', 'conversations', `${input.sessionId}.db`);
    const previous = existsSync(usagePath) ? new DatabaseSync(usagePath) : undefined;
    const generation = Number(previous?.prepare('SELECT COALESCE(MAX(idx), -1) + 1 AS next FROM gen_metadata').get().next ?? 0);
    previous?.close();
    const boundaries = inputGenerations.get(input.sessionId) ?? [];
    boundaries.push(generation);
    inputGenerations.set(input.sessionId, boundaries);
    if (command === 'native tools') {
      for (const name of ['search_web', 'generate_image']) {
        await client.sessionUpdate({ sessionId: input.sessionId, update: {
          sessionUpdate: 'tool_call', toolCallId: name, name, title: name, status: 'in_progress', rawInput: { prompt: name },
        } });
        await client.sessionUpdate({ sessionId: input.sessionId, update: {
          sessionUpdate: 'tool_call_update', toolCallId: name, status: 'in_progress', rawOutput: name + ' result',
          content: name === 'generate_image' ? [{ type: 'content', content: { type: 'image', mimeType: 'image/png', data: 'YWJj' } }] : [],
        } });
        await client.sessionUpdate({ sessionId: input.sessionId, update: {
          sessionUpdate: 'tool_call_update', toolCallId: name, status: 'completed',
        } });
      }
      return { stopReason: 'end_turn' };
    }
    if (command === 'fail') throw new RequestError(-32000, 'Request failed');
    if (command === 'refuse') return { stopReason: 'refusal' };
    if (command === 'file-tools' || command === 'page-tool') {
      const server = (await readServers()).openchamber;
      const _meta = { 'antigravity.google/conversation_id': input.sessionId };
      const tools = new Client({ name: 'fixture', version: '1' });
      await tools.connect(new StreamableHTTPClientTransport(new URL(server.serverUrl), { requestInit: { headers: server.headers } }));
      try {
        if (command === 'file-tools') {
          for (const tool of [
            { name: 'write', arguments: { path: 'proof.txt', content: 'line one\nline two\n' } },
            { name: 'edit', arguments: { path: 'proof.txt', oldString: 'line two', newString: 'edited line' } },
            { name: 'patch', arguments: { patchText: '*** Begin Patch\n*** Update File: proof.txt\n@@\n-line one\n+patched line\n*** End Patch' } },
          ]) {
            const code = `return await tools.file.${tool.name}(${JSON.stringify(tool.arguments)});`;
            const result = await tools.callTool({ name: 'execute', arguments: { code }, _meta });
            if (!result.structuredContent?.ok) throw new Error(JSON.stringify(result.content));
          }
        } else {
          await tools.callTool({ name: 'render', arguments: { html: '<button>Answer</button>', title: 'Choose', awaitAnswer: true }, _meta });
        }
      } finally { await tools.close(); }
      await client.sessionUpdate({ sessionId: input.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } } });
      return { stopReason: 'end_turn' };
    }
    const text = command === 'mcp-catalog'
      ? JSON.stringify(Object.entries(await readServers()).map(([name, server]) => ({
        name, path: new URL(server.serverUrl).pathname, timeout: server.timeoutSeconds,
        eager: server.tools[name === 'request' ? 'user_input_async' : 'execute'].eager,
      })))
      : input.prompt.filter(part => part.type === 'text').map(part => part.text).join('');
    if (text === 'native usage') {
      const usage = { inputTokens: 9, outputTokens: 4, thoughtTokens: 2, cachedReadTokens: 23, cachedWriteTokens: 2, totalTokens: 38 };
      const report = (used, turnUsage) => client.sessionUpdate({ sessionId: input.sessionId,
        update: { sessionUpdate: 'usage_update', used, size: 128, _meta: { antigravity: { turnUsage } } } });
      await report(5, { inputTokens: 4, outputTokens: 1, totalTokens: 5 });
      await report(33, usage);
      await client.sessionUpdate({ sessionId: input.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
      return { stopReason: 'end_turn', usage };
    }
    const nativeArchive = command === 'native archive' || command === 'native active';
    const threshold = command === 'compact between calls' || command === 'compact after answer' || nativeArchive;
    const continuation = command?.startsWith('Continue the unfinished user request');
    const compact = command?.startsWith('<openchamber_compaction>');
    if (command === 'usage' || threshold || continuation || compact) {
      await client.sessionUpdate({ sessionId: input.sessionId, update: { sessionUpdate: 'usage_update', used: 32, size: 128 } });
      mkdirSync(path.dirname(usagePath), { recursive: true });
      const db = new DatabaseSync(usagePath);
      db.exec(`CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE IF NOT EXISTS executor_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE IF NOT EXISTS parent_references (data BLOB);
        CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (data BLOB);
        CREATE TABLE IF NOT EXISTS battle_mode_infos (data BLOB);
        CREATE TABLE IF NOT EXISTS trajectory_meta (trajectory_id TEXT, cascade_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB, status INTEGER)`);
      db.prepare('INSERT OR IGNORE INTO trajectory_meta VALUES (?, ?)').run('test-trajectory', input.sessionId);
      const count = db.prepare('SELECT COUNT(*) AS count FROM steps WHERE step_type = 14').get().count;
      for (const start of boundaries.slice(count)) {
        db.prepare('INSERT INTO steps(step_type, metadata, step_payload, status) VALUES (14, ?, ?, 3)').run(
          Uint8Array.from([162, 1, 2, 24, start]), Buffer.from(command));
      }
      const name = Buffer.from(selectedModels.get(input.sessionId) ?? 'fixture');
      const chat = [34, 10, 16, threshold ? 51 : 5, 24, 4, 32, 2, 40, 23, 72, 2, 74, 4, 82, 2, 32, threshold ? 100 : 64, 154, 1, name.length, ...name];
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(generation, Uint8Array.from([10, chat.length, ...chat]));
      if (nativeArchive) {
        const folder = path.join(profile, 'antigravity-acp', 'brain', input.sessionId);
        mkdirSync(folder, { recursive: true });
        const file = path.join(folder, 'generated image.jpg');
        await fs.writeFile(file, 'generated');
        for (const name of ['search_web', 'generate_image', 'manage_task']) {
          const toolCallId = 'call_' + name;
          await client.sessionUpdate({ sessionId: input.sessionId, update: {
            sessionUpdate: 'tool_call', toolCallId, name, title: name, status: 'in_progress', rawInput: { prompt: name },
          } });
          await client.sessionUpdate({ sessionId: input.sessionId, update: {
            sessionUpdate: 'tool_call_update', toolCallId, status: 'completed',
          } });
          const metadata = proto({ 4: proto({ 1: toolCallId, 2: name }) });
          const result = proto({ 1: name + ' native output', ...name === 'generate_image' && {
            4: proto({ 1: 'image/jpeg', 5: pathToFileURL(file).href }),
          } });
          db.prepare('INSERT INTO steps(step_type, metadata, step_payload, status) VALUES (132, ?, ?, 3)')
            .run(metadata, proto({ 5: metadata, 140: proto({ 2: result }) }));
        }
        if (command === 'native active') {
          db.close();
          const waiting = new Promise(resolve => pending.set(input.sessionId, resolve));
          await client.sessionUpdate({ sessionId: input.sessionId, update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Images ready' },
          } });
          return waiting;
        }
        db.close();
        return { stopReason: 'end_turn' };
      }
      if (compact) {
        db.prepare('INSERT INTO steps(step_type, metadata, status) VALUES (15, ?, 3)').run(Uint8Array.from([98, 1, 97]));
        db.close();
        if (existsSync(path.join(profile, 'fail-compaction'))) {
          boundaries.pop();
          throw new RequestError(-32000, 'Compaction request failed');
        }
        if (existsSync(path.join(profile, 'refuse-compaction'))) {
          boundaries.pop();
          return { stopReason: 'refusal' };
        }
        await client.sessionUpdate({ sessionId: input.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Private handoff' } } });
        return { stopReason: 'end_turn' };
      }
      db.close();
      if (command === 'compact between calls') {
        await fs.writeFile(`${usagePath}.compact`, '');
        return { stopReason: 'end_turn' };
      }
      await client.sessionUpdate({ sessionId: input.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'read', title: 'Read file', status: 'in_progress' } });
    }
    const waiting = command?.split('\n\n').at(-1) === 'working' ? new Promise(resolve => { pending.set(input.sessionId, resolve); }) : undefined;
    await client.sessionUpdate({ sessionId: input.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
    if (waiting) return waiting;
    pending.get(input.sessionId)?.({ stopReason: 'end_turn' });
    pending.delete(input.sessionId);
    return { stopReason: 'end_turn' };
  },
}), ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
await connection.closed;
