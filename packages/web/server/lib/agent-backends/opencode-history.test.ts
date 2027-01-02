import { test } from 'node:test';
import { countText } from '@openchamber/sdk/conversations/o200k';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CheckpointSpan, MessageRecord } from '@openchamber/sdk/conversations/http';
import type { JsonValue, ToolPart } from '@openchamber/sdk/conversations/model';
import { createConversationStorage } from './conversation-storage.js';
import { createConversationRuntime } from './conversation-runtime.js';
import { shellMessageRecords } from '../opencode/message-shells.js';
import { OpenCode } from '@opencode/client';
import { createOpenCodeConversations } from './opencode-conversations.js';
import { openCodeCheckpoint } from './opencode-checkpoint.js';
import { toolHistory } from './tool-history.js';
import { isRecord } from '../shared/object-guards.js';
import { recentAntigravityContext } from './antigravity-checkpoint.js';
import { createOpenCodeAdapter } from './opencode-adapter.js';
import { createConversationCatalog } from './conversation-catalog.js';
import { projectSession } from '@openchamber/sdk/conversations/opencode';
import type { SyncEvent } from '@openchamber/sdk/conversations/events';
import { createApplicationSessions } from './sessions.js';
import { createBackendRegistry } from './registry.js';
import express from 'express';
import { registerSessionFoldersRoutes } from '../session-folders/routes.js';

test('summary references resolve only against archives owned by the conversation', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'summary-archives-'));
  const storage = createConversationStorage(directory);
  t.after(async () => { storage.close(); await fs.rm(directory, { recursive: true }); });
  for (const stem of ['3/468', '5/468', '5/592', '5/563', '5/565', '5/566', '8/592', '0/5']) {
    const file = path.join(storage.outputs.root, stem + '.output.txt');
    storage.index.run('INSERT INTO tool_outputs(session_id,message_id,file) VALUES (?,?,?)',
      [stem === '8/592' ? 'other' : 'session', stem, file]);
  }
  const checked = storage.outputs.checkSummary('session',
    '5/468.output.txt 468.output.txt 592.output.txt 563/565/566.output.txt /tmp/592.output.txt');
  assert.ok(checked.startsWith('5/468.output.txt 468.output.txt 5/592.output.txt 5/563.output.txt, 5/565.output.txt, 5/566.output.txt /tmp/592.output.txt'));
  assert.match(checked, /ambiguous: 3\/468.output.txt, 5\/468.output.txt/);
  assert.doesNotMatch(checked, /8\/592/);
  const check = (s: string) => storage.outputs.checkSummary('session', s);
  assert.equal(check('563/565.output.txt'), '5/563.output.txt, 5/565.output.txt');
  assert.match(check('5/563/565/566.output.txt'), /^5\/563\/565\/566\.output\.txt\n[\s\S]*ambiguous/);
  const unrelated = 'C:\\logs\\563.output.txt 563.output.txt.bak ./563.output.txt';
  assert.equal(check(unrelated), unrelated);
});

test('OpenCode rebuilds numbered history through the compacted message and archives tool calls and images', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-checkpoint-'));
  const storage = createConversationStorage(directory);
  t.after(async () => { storage.close(); await fs.rm(directory, { recursive: true }); });
  const sessionID = 'ses_history';
  const user = (id: string, text: string): MessageRecord => ({
    info: { sessionID, id, role: 'user', time: { created: 1 } },
    parts: [{ sessionID, messageID: id, id: 'text', type: 'text', text }],
  });
  const request = user('request', 'first ]]> request');
  request.parts.push({ sessionID, messageID: 'request', id: 'image', type: 'file', mime: 'image/png', url: 'data:image/png;base64,YQ==' });
  const owner = { sessionID, messageID: 'answer' };
  const answer: MessageRecord = {
    info: { sessionID, id: owner.messageID, role: 'assistant', time: { created: 2, completed: 3 }, agent: 'build', modelID: 'gpt', providerID: 'openai', finish: 'stop' },
    parts: [
      { ...owner, id: 'start', type: 'text', text: 'working' },
      { ...owner, id: 'call', type: 'tool', callID: 'call', tool: 'exec_command', state: {
        status: 'completed', input: { cmd: 'echo ' + 'x'.repeat(764) }, output: 'private output', metadata: { exit_code: 0 }, time: { start: 2, end: 3 },
      } },
      { ...owner, id: 'end', type: 'text', text: 'finished' },
    ],
  };
  const read = async () => (await openCodeCheckpoint({
    async messages(_, { cursor }) {
      return cursor ? { items: [answer, request], cursor: {} }
        : { items: [user('pending', 'queued'), user('latest', 'follow-up')], cursor: { next: 'older' } };
    },
  }, storage.outputs, sessionID, 'latest', 125)).text;
  const text = await read();
  assert.match(text, /\[user 124\]\nfirst \]\]\]\]><!\[CDATA\[> request\n\[image: \d+\/\d+.png\]/);
  assert.match(text, /\[assistant\]\nworking[\s\S]*exec_command[\s\S]*\[assistant 124\]\nfinished\n\[user 125\]\nfollow-up/);
  assert.doesNotMatch(text, /queued|private output|base64|x{193}/);
  const call = JSON.parse(text.split('\n').find(line => line.startsWith('{"tool"')) ?? '');
  assert.equal(call.exit_code, 0);
  assert.equal(await fs.readFile(path.join(storage.outputs.root, call.output_file), 'utf8'), 'private output');
  assert.equal(JSON.parse(await fs.readFile(path.join(storage.outputs.root, call.input_file), 'utf8')).cmd.length, 769);
  assert.equal(await read(), text);
  const large = user('large', 'start' + '🌏'.repeat(42000) + 'end');
  large.parts.push({ sessionID, messageID: 'large', id: 'doc', type: 'file', mime: 'text/plain', url: 'file:///tmp/data.txt' });
  const { text: overflow } = await openCodeCheckpoint({
    async messages() { return { items: [user('last', 'latest'), large, request], cursor: {} }; },
  }, storage.outputs, sessionID, 'last', 3);
  assert.match(overflow, /\[user 1\][\s\S]*\[user 2\]\nstart🌏+…\[\d+ tokens omitted\]…🌏+end\n.*data.txt.*\n\[user 3\]\nlatest/u);
  assert.ok(countText(overflow) <= 40_000);
  const prompts = Array.from({ length: 38 }, (_, i) => user('older-' + i, ' hello'.repeat(600)));
  const { text: layered, counts } = await openCodeCheckpoint({
    async messages() { return { items: [user('full', ' recent'.repeat(21_700)), ...prompts, large], cursor: {} }; },
  }, storage.outputs, sessionID, 'full', 40);
  assert.ok(counts.total <= 40_000);
  assert.ok(layered.includes('[user 40]\n' + ' recent'.repeat(21_700) + ']]>'));
  assert.match(layered, /\[user 39\]\n( hello){256}…\[88 tokens omitted\]…( hello){256}\n/);
  assert.match(layered, /\[user 2\]\n( hello){128}…\[344 tokens omitted\]…( hello){128}\n/);
  assert.match(layered, /\[user 1\]\nstart🌏+…\[\d+ tokens omitted\]…🌏+end\n.*data.txt/u);
  assert.doesNotMatch(layered, /�/);
  const stores = Array.from({ length: 20 }, (_, i) => ({ key: i + ']]>'.repeat(169), description: ']]>'.repeat(170), bytes: 2 }));
  const escaped = await openCodeCheckpoint({
    async messages() { return { items: [user('last', 'latest')], cursor: {} }; },
  }, storage.outputs, sessionID, 'last', 1, stores);
  assert.ok(escaped.counts.total <= 40_000);
  assert.match(escaped.text, /\[user 1\]\nlatest/);
  const context = (text: string, metadata: Record<string, JsonValue>): MessageRecord => ({
    info: { sessionID, id: text, role: 'synthetic', origin: 'host', text, metadata, time: { created: 1 } }, parts: [],
  });
  const { text: older } = await openCodeCheckpoint({
    async messages() {
      return { items: [user('last', 'z'.repeat(153000)), context('hidden', {}), context('option', { source: 'openchamber-async-question' }),
        request, context('quote', { openchamberContext: { kind: 'chat-quote' } })], cursor: {} };
    },
  }, storage.outputs, sessionID, 'last', 2);
  assert.match(older, /\[context: reference\]\nquote\n\[user 1\][\s\S]*\[context: answer\]\noption\n\[user 2\]/);
  assert.doesNotMatch(older, /hidden/);
});

test('both checkpoints preserve the request, earlier work and prior dialogue as one turn grows', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'long-turn-'));
  const storage = createConversationStorage(directory);
  t.after(async () => { storage.close(); await fs.rm(directory, { recursive: true }); });
  const sessionID = 'ses_long';
  const message = (id: string, role: 'user' | 'assistant', text: string): MessageRecord => ({
    info: role === 'user' ? { sessionID, id, role, time: { created: 1 } }
      : { sessionID, id, role, time: { created: 1, completed: 2 }, agent: 'build', modelID: 'gpt', providerID: 'openai', finish: 'stop' },
    parts: [{ sessionID, messageID: id, id: id + '-text', type: 'text', text }],
  });
  const records = [message('old', 'user', 'original constraint'), message('answer', 'assistant', 'previous decision')];
  const read = async () => {
    storage.saveMessages(records, 0);
    const spans: CheckpointSpan[] = [];
    const agy = storage.session(sessionID, db => recentAntigravityContext(db, sessionID, storage.outputs, undefined, [], spans));
    const { text: opencode, spans: native, counts } = await openCodeCheckpoint({
      async messages() { return { items: records.toReversed(), cursor: {} }; },
    }, storage.outputs, sessionID, 'work', 2);
    assert.deepEqual(spans, native);
    assert.deepEqual(spans.slice(0, 4).map(([section]) => section), ['other', 'user', 'assistant', 'user']);
    assert.ok(spans.some(([section]) => section === 'tool'));
    assert.equal(spans.map(([, start, length]) => agy.slice(start, start + length)).join('\n'), agy);
    assert.equal(counts.total, countText(opencode));
    assert.ok(counts.total <= 40_000);
    assert.equal(opencode, '<recent-context>\n<![CDATA[' + agy + ']]>\n</recent-context>');
    return agy;
  };
  const progress = Array.from({ length: 180 }, (_, i) => message('step' + i, 'assistant', 'p'.repeat(1200)));
  const { text: sampled } = await openCodeCheckpoint({ async messages() { return { items: progress, cursor: {} }; } },
    storage.outputs, sessionID, 'step0', 0);
  assert.match(sampled, /p{384}…\[432 bytes omitted\]…p{384}/);
  assert.doesNotMatch(sampled, /…\[1200 bytes omitted\]/);
  const request = message('current', 'user', 'begin' + '测'.repeat(15000) + 'middle' + '试'.repeat(15000) + 'end');
  request.parts.push({ sessionID, messageID: 'current', id: 'image', type: 'file', mime: 'image/png', url: 'data:image/png;base64,YQ==' });
  const work = message('work', 'assistant', 'initial plan');
  const command = (id: string, metadata: Record<string, JsonValue>): ToolPart => ({
    sessionID, messageID: 'work', id, type: 'tool', callID: id, tool: 'exec_command', state: {
      status: 'completed', input: { cmd: id }, metadata, time: { start: 1, end: 2 }, output: '{"output":"missing dependency"}',
    },
  });
  work.parts.push({ ...command('edit', {}), tool: 'file_edit' }, command('failed', { exit_code: 42 }),
    command('background', { status: 'running', session_id: 'job-7' }),
    { ...command('script', {}), tool: 'openchamber_execute' },
    { ...command('internal', { codeModeParent: 'script' }), tool: 'file_patch' });
  records.push(request, work);
  assert.ok((await read()).includes('middle'));
  for (const round of [1, 2]) {
    for (let i = 0; i < 160; i++) {
      work.parts.push({ sessionID, messageID: 'work', id: round + '-' + i, type: 'text', text: 'step ' + i + ' ' + 'x'.repeat(900) });
    }
    work.parts.push(command('latest-' + round, { exit_code: 0 }));
    const history = await read();
    assert.ok(history.includes('[user 1]\noriginal constraint\n[assistant 1]\nprevious decision\n[user 2]\nbegin'));
    assert.ok(!history.includes('middle') && !history.includes('�'));
    assert.match(history, /测+…\[\d+ bytes omitted\]…试+end\n\[image: \d+\/\d+.png\]/u);
    assert.match(history, /initial plan[\s\S]*file_edit.*output_file[\s\S]*"exit_code":42.*missing dependency[\s\S]*"session_id":"job-7"/);
    assert.ok(history.includes('openchamber_execute') && !history.includes('internal'));
    assert.ok(history.split('\n').at(-1)?.includes('latest-' + round));
  }
  const note = '- 修复了中间结论丢失\n- MR !123 仍待验证';
  const suffix = '\n\n:::turn_summary\n' + note + '\n:::';
  records[1] = message('answer', 'assistant', '长'.repeat(800) + suffix);
  const older = await read();
  assert.ok(older.includes('[assistant summary 1]\n' + note));
  assert.doesNotMatch(older, /长|:::turn_summary/);
  const saved = storage.message(sessionID, 'answer')?.parts[0];
  assert.ok(saved?.type === 'text');
  assert.equal(saved.text, '长'.repeat(800));
  assert.equal(saved.metadata?.openchamberTurnSummary, note);
  records[1] = message('answer', 'assistant', '短'.repeat(256) + suffix);
  assert.ok((await read()).includes('[assistant 1]\n' + '短'.repeat(256) + '\n[user 2]'));
  records[1] = message('answer', 'assistant', 'x'.repeat(900));
  assert.match(await read(), /x{384}…\[132 bytes omitted\]…x{384}/);
  work.parts.length = 2;
  records[2] = message('current', 'user', 'short request');
  records[1] = message('answer', 'assistant', '长'.repeat(800) + suffix);
  const recent = await read();
  assert.ok(recent.includes('[assistant 1]\n' + '长'.repeat(800)));
  assert.doesNotMatch(recent, /:::turn_summary|MR !123/);
});

test('long answers to async questions and the latest reply survive the recent history boundary', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'long-answer-'));
  const storage = createConversationStorage(directory);
  t.after(async () => { storage.close(); await fs.rm(directory, { recursive: true }); });
  const sessionID = 'ses_async';
  const reply = 'r'.repeat(78_000);
  const items: MessageRecord[] = [
    { info: { sessionID, role: 'assistant', id: 'reply', time: { created: 1 }, agent: 'build', modelID: 'gpt', providerID: 'openai' },
      parts: [{ sessionID, messageID: 'reply', id: 'text', type: 'text', text: reply }] },
    { info: { sessionID, role: 'synthetic', id: 'async', time: { created: 1 }, origin: 'host',
      metadata: { source: 'openchamber-async-question' }, text: 'option' + 'x'.repeat(13_000) + 'confirmed' }, parts: [] },
    { info: { sessionID, role: 'user', id: 'request', time: { created: 1 } },
      parts: [{ sessionID, messageID: 'request', id: 'text', type: 'text', text: 'hi' }] },
  ];
  const read = async () => (await openCodeCheckpoint({ async messages() { return { items, cursor: {} }; } }, storage.outputs, sessionID, 'reply', 1)).text;
  const history = await read();
  assert.ok(history.includes('[user 1]\nhi\n[context: answer]\noption'));
  assert.ok(history.includes('confirmed\n[assistant]\n' + reply));
  const latest = items[0];
  assert.ok(latest);
  for (let i = 0; i < 20; i++) {
    latest.parts.unshift({ sessionID, messageID: 'reply', id: 'step-' + i, type: 'text', text: 'work'.repeat(300) + i });
  }
  const crowded = await read();
  assert.ok(crowded.includes('confirmed') && crowded.includes('work'));
  assert.match(crowded, /\[assistant\]\nr{37000,}…\[\d+ bytes omitted\]…r{37000,}/);
  assert.ok(countText(crowded) <= 22_000);
});

test('both checkpoints budget script previews with keys and files from actual child calls', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'script-context-'));
  const storage = createConversationStorage(directory);
  t.after(async () => { storage.close(); await fs.rm(directory, { recursive: true }); });
  const sessionID = 'ses_scripts';
  const parts: ToolPart[] = [];
  const code = 'const prefix = 1; ' + 'let n = 456; '.repeat(120) + 'return prefix;';
  function add(id: string, tool: string, input: Record<string, JsonValue>, parent?: string, files?: JsonValue[]) {
    parts.push({ sessionID, messageID: 'answer', type: 'tool', id, callID: id, tool, state: {
      status: 'completed', input, output: '{}', time: { start: 1, end: 2 },
      ...parent && { metadata: { codeModeParent: parent, ...files && { files } } },
    } });
  }
  add('first', 'openchamber_execute', { code, summary: 'Inspect inputs' });
  add('inspect', 'openchamber_commands_exec_command', { cmd: 'cat config.json once.txt' }, 'first');
  add('second', 'openchamber_execute', { code, summary: 'Write result and saved.py' });
  add('save', 'openchamber_commands_store', { key: 'computed-key', value: 'hidden value' }, 'second');
  add('save-short', 'openchamber_commands_store', { key: 'a', value: 3 }, 'second');
  add('write', 'openchamber_commands_file_write', { path: 'src/result.py' }, 'second');
  add('patch', 'openchamber_commands_file_patch', { patchText: '*** Update File: src/saved.py\n*** Add File: src/new.py' }, 'second');
  add('retry', 'openchamber_commands_file_patch', { patch_file: '/tmp/patch.diff' }, 'second', [{ file: '/src/moved.ts', movedFrom: '/src/old.ts' }]);
  add('check', 'openchamber_commands_exec_command', { cmd: 'cat config.json' }, 'second');
  const poll = 'await tools.write_stdin({ session_id: "proc", chars: "" });' + ' // wait'.repeat(23);
  add('wait', 'openchamber_execute', { code: poll, summary: 'Wait for checks' });
  add('poll', 'openchamber_commands_write_stdin', { chars: '', session_id: 'proc' }, 'wait');
  const answer: MessageRecord = { info: { sessionID, id: 'answer', role: 'assistant', time: { created: 1, completed: 2 },
    agent: 'build', modelID: 'gpt', providerID: 'openai' }, parts };
  storage.saveMessages([answer], 0);
  const agy = storage.session(sessionID, db => recentAntigravityContext(db, sessionID, storage.outputs));
  const oc = await openCodeCheckpoint({ async messages() { return { items: [answer], cursor: {} }; } }, storage.outputs, sessionID, 'answer', 0);
  assert.equal(oc.text, '<recent-context>\n<![CDATA[' + agy + ']]>\n</recent-context>');
  const [first, second, wait] = agy.split('\n').slice(-3).map(line => JSON.parse(line));
  assert.deepEqual(second.store, ['computed-key', 'a']);
  assert.deepEqual(second.files.sort(), ['config.json', 'moved.ts', 'new.py', 'old.ts', 'result.py']);
  assert.equal(first.files, undefined);
  assert.equal(wait.input.code, undefined);
  assert.ok(second.input.code.length > first.input.code.length);
  assert.doesNotMatch(agy, /hidden value|once.txt/);
  const baseline = parts.filter(part => part.tool === 'openchamber_execute')
    .map(part => toolHistory(part, storage.outputs.references(part), storage.outputs.root, undefined, undefined, 1));
  const price = (value: JsonValue | typeof baseline) => countText(JSON.stringify(value));
  const codeBudget = baseline.reduce((total, { input }) => {
    assert.ok(isRecord(input) && 'code' in input);
    return total + price({ code: input.code }) - 1;
  }, 0);
  const allowance = Math.floor(codeBudget * 0.04);
  assert.ok(price([first, second, wait]) <= price(baseline) + allowance);
  assert.ok(price({ code: first.input.code }) + price({ code: second.input.code }) - 2
    + price({ store: second.store, files: second.files }) <= codeBudget + allowance);
  for (const entry of [first, second, wait]) {
    assert.equal(JSON.parse(await fs.readFile(path.join(storage.outputs.root, entry.input_file), 'utf8')).code, entry === wait ? poll : code);
  }
});

test('checkpoints keep the latest command outcome, mixed work and recoverable script previews', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-waits-'));
  const storage = createConversationStorage(directory);
  t.after(async () => { storage.close(); await fs.rm(directory, { recursive: true }); });
  const sessionID = 'ses_waits';
  const code = 'a'.repeat(800);
  const messages: MessageRecord[] = [];
  function script(id: string, summary: string, command?: string, chars = '', exit?: number) {
    const owner = { sessionID, messageID: id };
    const time = { start: 1, end: 2 };
    const parts: ToolPart[] = [{ ...owner, id, type: 'tool', callID: id, tool: 'openchamber_execute',
      state: { status: 'completed', input: { code, summary }, output: '{}', time } }];
    if (command) {
      const child: ToolPart = { ...owner, id: id + '-child', type: 'tool', callID: id + '-child', tool: 'openchamber_commands_' + command,
        state: { status: 'completed', input: { chars, session_id: 'cmd', ...id === 'page' && { offset: -20, length: 10 } }, output: '', time,
          metadata: { codeModeParent: id, session_id: 'cmd', ...exit === undefined ? { status: 'running' } : { status: 'completed', exit_code: exit } } } };
      parts.push(child);
      if (id === 'mixed') parts.push({ ...child, id: 'other', tool: 'load', callID: 'other' });
    }
    messages.unshift({ info: { sessionID, id, role: 'assistant', time: { created: 1, completed: 2 },
      agent: 'build', modelID: 'gpt', providerID: 'openai' }, parts });
  }
  script('old', 'old');
  script('plain', '');
  for (let i = 0; i < 10; i++) script('extra' + i, '');
  script('start', 'start', 'exec_command');
  script('wait', 'wait', 'write_stdin');
  script('page', 'page', 'write_stdin');
  script('input', 'input', 'write_stdin', 'y');
  script('mixed', 'mixed', 'write_stdin');
  script('end', 'end', 'write_stdin', '', 0);
  script('again', 'again', 'exec_command');
  script('failed', 'failed', 'write_stdin', '', 2);
  script('latest', 'latest', 'exec_command');
  const { text: result } = await openCodeCheckpoint({ async messages() { return { items: messages, cursor: {} }; } },
    storage.outputs, sessionID, 'latest', 1);
  const entries = result.split(']]>')[0]?.split('\n').filter(line => line.startsWith('{"tool":')).map(line => JSON.parse(line)) ?? [];
  assert.deepEqual(entries.slice(12).map(row => row.input.summary), ['start', 'page', 'input', 'mixed', 'end', 'again', 'failed', 'latest']);
  assert.deepEqual(entries.filter(row => row.childIssues).map(row => row.childIssues[0].status), ['failed', 'running']);
  assert.equal(entries.at(-2).childIssues[0].exit_code, 2);
  assert.deepEqual(entries.at(-4).finished, [{ session_id: 'cmd', exit_code: 0 }]);
  assert.deepEqual(entries.at(-3).started, [{ index: 1, session_id: 'cmd' }]);
  assert.equal(entries.at(-4).input.code, undefined);
  assert.ok(entries.find(row => row.input.summary === 'page').input.code);
  assert.deepEqual([1, 11, -2, -1].map(index => entries.at(index).input.code.indexOf('…')), [96, 192, 192, 192]);
  assert.ok(entries[0].input.code.includes('…'));
  for (const entry of entries) assert.equal(JSON.parse(await fs.readFile(path.join(storage.outputs.root, entry.input_file), 'utf8')).code, code);
});

for (const kind of ['ordinary', 'side chat', 'subagent'] as const) test(`${kind} forks publish their session relationship before becoming visible`, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-side-chat-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const storage = createConversationStorage(directory);
  const history = createConversationRuntime(storage);
  t.after(() => history.close());
  const parent = { id: 'parent', projectID: 'project', title: 'Parent', location: { directory }, agent: 'build', model: { providerID: 'test', id: 'test' }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: 1, updated: 1 } };
  storage.catalog.save(projectSession(parent), 'opencode');
  await fs.writeFile(path.join(directory, 'sessions-directories.json'), JSON.stringify({ version: 1, foldersMap: { [directory]: [{ id: 'models', name: 'Models', sessionIds: [parent.id], createdAt: 1 }] }, collapsedFolderIds: [], updatedAt: 1 }));
  const folders = registerSessionFoldersRoutes(express(), { fsPromises: fs, path, openchamberDataDir: directory });
  const metadata = kind === 'side chat' ? { openchamber: { sideChat: { temporary: true, parentSessionID: parent.id, boundary: null } } } : undefined;
  const event: SyncEvent = { type: 'session.forked', properties: { sessionID: 'child', parentID: parent.id } };
  const published: SyncEvent[] = [];
  const client = OpenCode.make({ baseUrl: 'http://127.0.0.1', fetch: async request => {
    if (new URL(String(request)).pathname.endsWith('/fork')) {
      assert.equal(catalog.project(event, 'live'), undefined);
      const previousFork: SyncEvent = { type: 'session.forked', properties: { sessionID: 'previous_child', parentID: parent.id } };
      assert.equal(catalog.project(previousFork, 'replay'), previousFork);
      assert.equal(published.length, 0);
      return Response.json({ data: { ...parent, id: 'child' } });
    }
    if (kind === 'subagent') assert.equal(storage.catalog.get('child')?.parentID, parent.id);
    assert.deepEqual(storage.catalog.list({}).sessions.map(session => session.id), [parent.id]);
    return Response.json({ location: { directory }, data: [], cursor: {} });
  } });
  const adapter = createOpenCodeAdapter(history, () => client);
  const catalog = createConversationCatalog(storage.catalog, { opencode: adapter, antigravity: { ...adapter, id: 'antigravity' } }, events => {
    assert.deepEqual(storage.catalog.get('child')?.metadata, metadata);
    if (kind === 'subagent') assert.deepEqual(storage.catalog.list({ parentID: parent.id }).sessions.map(s => s.title), ['worker']);
    published.push(...events);
  }, folders.inheritFork);
  const api = catalog.adapters.opencode.conversations({ directory });
  const application = createApplicationSessions({ openCode: async () => client, registry: createBackendRegistry(catalog.adapters, new Map(), Promise.resolve(), catalog.list) });
  storage.memory.store({ key: 'checks', value: [1] }, parent.id);
  const child = kind === 'ordinary' ? await application.fork(parent.id) : await api.fork(parent.id, undefined, metadata, kind === 'subagent' ? session => storage.catalog.change(session.id, session, {
    delegation: { parentID: parent.id, name: 'worker' }, title: 'worker',
  }) : undefined);
  assert.deepEqual(child.metadata, metadata);
  assert.deepEqual(storage.memory.load({ key: 'checks' }, child.id), { value: [1] });
  storage.memory.clear(child.id);
  assert.deepEqual(storage.memory.load({ key: 'checks' }, parent.id), { value: [1] });
  assert.equal(child.title, kind === 'subagent' ? 'worker' : 'Parent (2)');
  const filed = JSON.parse(await fs.readFile(path.join(directory, 'sessions-directories.json'), 'utf8'));
  assert.deepEqual(filed.foldersMap[directory][0].sessionIds, kind === 'subagent' ? [parent.id] : [parent.id, child.id]);
  assert.deepEqual(published, kind === 'subagent' ? [event] : [
    { type: 'session.patched', properties: { sessionID: child.id, patch: { title: 'Parent (2)' } } }, event,
  ]);
  assert.equal(catalog.project(event, 'live'), event);
});

for (const retry of [false, true]) test(`a failed OpenCode fork discards the child and withheld event ${retry ? 'on reconnect' : 'immediately'}`, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-failed-fork-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const storage = createConversationStorage(directory);
  const history = createConversationRuntime(storage);
  t.after(() => history.close());
  const parent = { id: 'parent', projectID: 'project', title: 'Parent', location: { directory }, agent: 'build', model: { providerID: 'test', id: 'test' }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: 1, updated: 1 } };
  storage.catalog.save(projectSession(parent), 'opencode');
  storage.memory.store({ key: 'checks', value: [1] }, parent.id);
  const removed: string[] = [];
  const published: SyncEvent[] = [];
  const client = OpenCode.make({ baseUrl: 'http://127.0.0.1', fetch: async (request, init) => {
    const url = new URL(String(request));
    if (url.pathname.endsWith('/fork')) {
      catalog.project({ type: 'session.forked', properties: { sessionID: 'child', parentID: parent.id } }, 'live');
      return Response.json({ data: { ...parent, id: 'child' } });
    }
    if (init?.method === 'DELETE') {
      removed.push(url.pathname.split('/').at(-1) ?? '');
      if (retry && removed.length === 1) throw new Error('offline');
      return new Response(null, { status: 204 });
    }
    if (removed.length) return Response.json({ data: [parent], cursor: {} });
    storage.beginDiff('child', 'partial', directory);
    throw new Error('copy interrupted');
  } });
  const adapter = createOpenCodeAdapter(history, () => client);
  const catalog = createConversationCatalog(storage.catalog, { opencode: adapter, antigravity: { ...adapter, id: 'antigravity' } }, events => published.push(...events));
  await assert.rejects(catalog.adapters.opencode.conversations({ directory }).fork(parent.id), retry ? /Failed to copy and discard fork/ : /copy interrupted/);
  assert.deepEqual(removed, ['child']);
  if (retry) {
    assert.deepEqual(storage.catalog.list({}).sessions.map(session => session.id), [parent.id]);
    assert.equal(catalog.project({ type: 'session.forked', properties: { sessionID: 'child', parentID: parent.id } }, 'replay'), undefined);
    await catalog.refresh();
    assert.deepEqual(removed, ['child', 'child']);
  }
  assert.deepEqual(published, []);
  assert.equal(storage.catalog.get('child'), undefined);
  assert.equal(storage.catalog.copyingFork('child'), false);
  assert.equal(storage.readSession('child', () => true), undefined);
  assert.deepEqual(storage.memory.load({ key: 'checks' }, 'child'), {});
  assert.deepEqual(storage.memory.load({ key: 'checks' }, parent.id), { value: [1] });
});

test('Host activity retains live output and reopens from disk', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-history-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const id = 'ses_history';
  const user: MessageRecord = { info: { id: 'msg_z', sessionID: id, role: 'user', time: { created: 10 } }, parts: [] };
  const assistant: MessageRecord = { info: { id: 'msg_a', sessionID: id, role: 'assistant', time: { created: 2 }, providerID: 'codex', modelID: 'gpt', agent: 'build' }, parts: [] };
  let history = createConversationRuntime(createConversationStorage(directory));
  t.after(() => history.close());
  history.record({ type: 'message.updated', properties: { info: user.info } });
  history.record({ type: 'message.updated', properties: { info: assistant.info } });
  history.record({ type: 'message.part.updated', properties: { sessionID: id, part: { id: 'text', sessionID: id, messageID: assistant.info.id, type: 'text', text: 'live reply' } } });
  const first = history.messages(id, { limit: 1 });
  assert.equal(first.items[0]?.info.id, assistant.info.id);
  assert.equal(first.items[0]?.parts[0]?.type === 'text' && first.items[0].parts[0].text, 'live reply');
  assert.deepEqual(history.messages(id, { limit: 1, cursor: first.cursor.next }).items, [user]);
  assert.deepEqual(history.messages(id, { order: 'asc' }).items.map(item => item.info.id), [user.info.id, assistant.info.id]);
  const tool = { id: 'tool', sessionID: id, messageID: assistant.info.id, type: 'tool' as const, callID: 'call', tool: 'exec_command', state: { status: 'pending' as const, input: {}, raw: '' } };
  history.record({ type: 'message.part.updated', properties: { sessionID: id, part: tool } });
  history.record({ type: 'message.part.delta', properties: { sessionID: id, messageID: assistant.info.id, partID: tool.id, field: 'raw', delta: '{"cmd":"pwd"}' } });
  const pending = history.message(id, assistant.info.id)?.parts[1];
  assert.equal(pending?.type === 'tool' && pending.state.status === 'pending' && pending.state.raw, '{"cmd":"pwd"}');
  const transition = (value: import('@openchamber/sdk/conversations/events').ToolTransition) => history.record({ type: 'message.tool.transition', properties: { sessionID: id, messageID: assistant.info.id, partID: tool.id, transition: value } });
  transition({ kind: 'called', input: { cmd: 'pwd' }, executed: true, start: 3 });
  transition({ kind: 'success', output: '/workspace', metadata: { title: 'pwd' }, executed: true, end: 4 });
  const exact = history.message(id, assistant.info.id);
  assert.ok(exact);
  const full = exact.parts[1];
  assert.equal(full?.type === 'tool' && full.state.status === 'completed' && full.state.output, '/workspace');
  const shell = shellMessageRecords([exact])[0]?.parts[1];
  assert.equal(shell?.type === 'tool' && shell.state.status === 'completed' && shell.state.output, '');
  assert.deepEqual(shell?.type === 'tool' && shell.state.status === 'completed' && shell.state.metadata?.openchamberContentShell, { chars: 10 });
  assert.deepEqual(history.message(id, assistant.info.id), exact);
  history.close();
  history = createConversationRuntime(createConversationStorage(directory));
  assert.deepEqual(history.message(id, assistant.info.id), exact);
  await fs.mkdir(path.join(directory, 'tool-activity'));
  await fs.writeFile(path.join(directory, 'tool-activity', `${id}.jsonl`), 'archived log');
  history.remove(id);
  assert.deepEqual(history.messages(id, {}).items, []);
  await assert.rejects(fs.stat(path.join(directory, 'tool-activity', `${id}.jsonl`)), { code: 'ENOENT' });
});

test('OpenCode reads only the requested native page and exact message', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-pages-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const history = createConversationRuntime(createConversationStorage(directory));
  t.after(() => history.close());
  const requests: URL[] = [];
  const message = { id: 'msg_user', type: 'user', time: { created: 1 }, text: 'Hello', files: [] };
  const client = OpenCode.make({ baseUrl: 'http://127.0.0.1', fetch: async input => {
    const url = new URL(String(input));
    assert.ok(!url.searchParams.has('cursor') || !url.searchParams.has('order'));
    requests.push(url);
    return Response.json(url.searchParams.has('limit') ? { data: [message], cursor: { next: 'native-older' } } : { data: message });
  } });
  const api = createOpenCodeConversations({ client, directory }, history);
  const page = await api.messages('ses_parent', { limit: 2, order: 'desc' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.searchParams.get('limit'), '2');
  assert.equal(page.items[0]?.info.id, message.id);
  assert.equal(page.cursor.next, 'native-older');
  await api.messages('ses_parent', { limit: 2, cursor: page.cursor.next, order: 'desc' });
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.searchParams.get('cursor'), 'native-older');
  assert.equal(requests[1]?.searchParams.has('order'), false);
  assert.equal((await api.message('ses_parent', message.id)).info.id, message.id);
  assert.equal(requests.length, 3);
});

test('OpenCode forks retain host tool results and diff content after deleting the parent', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-fork-tools-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const storage = createConversationStorage(directory);
  const history = createConversationRuntime(storage);
  t.after(() => history.close());
  const source: MessageRecord = { info: { id: 'parent_reply', sessionID: 'parent', role: 'assistant', providerID: 'test', modelID: 'test', agent: 'test', time: { created: 1 } }, parts: [] };
  history.record({ type: 'message.updated', properties: { info: source.info } });
  history.tool('parent', { id: 'execute', callID: 'native_call', messageID: 'parent_reply', namespace: 'openchamber', name: 'execute', input: {}, started: 1, completed: 2, result: { content: [{ type: 'text', text: 'Edited' }] } }, directory);
  history.tool('parent', { id: 'nested', callID: 'child_call', messageID: 'parent_reply', namespace: 'file', name: 'edit', input: {}, started: 1, completed: 2, metadata: { openchamberTurnDiff: { turnID: 'parent_turn' } }, result: { content: [{ type: 'text', text: 'Nested edit' }] } }, directory);
  storage.beginDiff('parent', 'parent_turn', directory);
  storage.saveEntry('parent', 'parent_turn', { entryID: 'edit', file: 'file.txt', status: 'modified', patch: '-before\n+after' }, 'parent_reply');
  storage.saveEntry('parent', 'parent_turn', { entryID: 'edit', file: 'file.txt', status: 'modified', patch: '-before\n+later' }, 'excluded_reply');
  const child: MessageRecord = { info: { ...source.info, id: 'child_reply', sessionID: 'child' }, parts: [{ id: 'child_native_part', messageID: 'child_reply', sessionID: 'child', type: 'tool', callID: 'native_call', tool: 'openchamber_execute', state: { status: 'completed', input: {}, output: 'Native output', time: { start: 1, end: 2 } } }] };
  const sourceInput: MessageRecord = { info: { id: 'parent_turn', sessionID: 'parent', role: 'user', time: { created: 0 } }, parts: [] };
  const childInput: MessageRecord = { info: { ...sourceInput.info, id: 'child_turn', sessionID: 'child' }, parts: [] };
  storage.beginDiff('parent', 'no-edit', directory);
  const empty: MessageRecord = { info: { ...sourceInput.info, id: 'no-edit' }, parts: [] };
  const emptyChild: MessageRecord = { info: { ...empty.info, id: 'copy-empty', sessionID: 'child' }, parts: [] };
  await history.fork('parent', 'child', async () => ({ items: [emptyChild, childInput, child], cursor: {} }), async () => ({ items: [empty, sourceInput, source, { ...source, info: { ...source.info, id: 'excluded_reply' } }], cursor: {} }));
  history.remove('parent');
  const copy = history.mergeMessages([child])[0];
  assert.deepEqual(copy?.parts.map(part => part.type === 'tool' && part.state.status === 'completed' && part.state.output), ['Edited', 'Nested edit']);
  assert.ok(copy?.parts.every(part => part.sessionID === 'child' && part.messageID === 'child_reply'));
  const nested = copy?.parts[1];
  assert.deepEqual(nested?.type === 'tool' && nested.state.status === 'completed' && nested.state.metadata?.openchamberTurnDiff, { turnID: 'child_turn' });
  assert.equal(storage.diff('child', 'child_turn')?.entries[0]?.patch, '-before\n+after');
  assert.deepEqual(storage.diff('child', 'copy-empty')?.entries, []);
});

test('display history admits queued messages, compaction and revert in event order', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-history-events-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const history = createConversationRuntime(createConversationStorage(directory));
  t.after(() => history.close());
  const id = 'ses_events';
  history.record({ type: 'message.updated', properties: { info: { id: 'queued', sessionID: id, role: 'synthetic', time: { created: 1 }, text: 'follow-up', pending: true } } });
  history.record({ type: 'message.updated', properties: { info: { id: 'reply', sessionID: id, role: 'user', time: { created: 2 } } } });
  history.record({ type: 'message.patched', properties: { sessionID: id, messageID: 'queued', patch: { time: { created: 3 } } } });
  assert.deepEqual(history.messages(id, { order: 'asc' }).items.map(item => item.info.id), ['reply', 'queued']);
  history.record({ type: 'message.updated', properties: { info: { id: 'compacting', sessionID: id, role: 'compaction', time: { created: 4 }, status: 'running', reason: 'auto', summary: '' } } });
  history.record({ type: 'message.compaction.delta', properties: { sessionID: id, delta: 'summary' } });
  const running = history.message(id, 'compacting');
  assert.equal(running?.info.role === 'compaction' && running.info.summary, 'summary');
  history.record({ type: 'message.updated', properties: { info: { id: 'completed-compaction', sessionID: id, role: 'compaction', time: { created: 5 }, status: 'completed', reason: 'auto', summary: 'final summary' } } });
  const messages = history.messages(id, { order: 'asc' }).items;
  assert.equal(messages.length, 3);
  assert.equal(messages[2]?.info.id, 'compacting');
  assert.equal(messages[2]?.info.role === 'compaction' && messages[2].info.summary, 'final summary');
  history.record({ type: 'session.revert.committed', properties: { sessionID: id, to: 'queued' } });
  assert.deepEqual(history.messages(id, {}).items.map(item => item.info.id), ['reply']);
  history.record({ type: 'session.deleted', properties: { sessionID: id } });
  assert.deepEqual(history.messages(id, {}).items, []);
  history.record({ type: 'message.updated', properties: { info: { id: 'shell-message', sessionID: id, role: 'shell', time: { created: 6 }, shellID: 'shell-native', command: 'pwd', status: 'running' } } });
  const output = { output: '/workspace', cursor: 10, size: 10, truncated: false };
  history.record({ type: 'message.patched', properties: { sessionID: id, messageID: 'shell:shell-native', patch: { time: { completed: 7 }, shell: { status: 'exited', exit: 0, output } } } });
  const shell = history.message(id, 'shell-message');
  assert.deepEqual(shell?.info.role === 'shell' && shell.info.output, output);
  assert.equal(shell?.info.role === 'shell' && shell.info.time.completed, 7);
});

test('host tool results keep their message and position across OpenCode history imports', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'conversation-tools-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const history = createConversationRuntime(createConversationStorage(directory));
  t.after(() => history.close());
  const id = 'ses_tools';
  const assistant: MessageRecord = { info: { id: 'assistant', sessionID: id, role: 'assistant', providerID: 'codex', modelID: 'gpt', agent: 'build', time: { created: 1 } }, parts: [] };
  history.record({ type: 'message.updated', properties: { info: assistant.info } });
  history.tool(id, { id: 'host', callID: 'native', partID: 'native', messageID: 'assistant', namespace: 'file', name: 'edit', input: { path: 'code.txt' }, started: 2 }, directory);
  history.record({ type: 'message.updated', properties: { info: { ...assistant.info, id: 'after-steer', time: { created: 3 } } } });
  history.tool(id, { id: 'host', callID: 'native', partID: 'native', messageID: 'assistant', namespace: 'file', name: 'edit', input: { path: 'code.txt' }, started: 2, completed: 4, result: { content: [{ type: 'text', text: 'Edited' }] } }, directory);
  const stored = history.message(id, 'assistant');
  assert.equal(stored?.parts[0]?.type === 'tool' && stored.parts[0].state.status === 'completed' && stored.parts[0].state.output, 'Edited');
  const afterSteer = history.message(id, 'after-steer');
  assert.ok(afterSteer);
  assert.deepEqual(afterSteer.parts, []);
  const merged = history.mergeMessages([{ ...assistant, parts: [{ id: 'native', type: 'tool', sessionID: id, messageID: 'assistant', callID: 'native', tool: 'file_edit', state: { status: 'running', input: {}, time: { start: 2 } } }] }, afterSteer]);
  assert.deepEqual(merged[0], stored);
  assert.deepEqual(history.message(id, 'assistant'), stored);
});

test('OpenCode history repairs only interrupted host activities and persists their outcomes', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'conversation-interrupted-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const storage = createConversationStorage(directory);
  const history = createConversationRuntime(storage);
  t.after(() => history.close());
  const sessionID = 'ses_interrupted';
  const messageID = 'msg_reply';
  const info = { id: messageID, sessionID, role: 'assistant' as const, providerID: 'codex', modelID: 'gpt', agent: 'build', time: { created: 1 } };
  history.record({ type: 'message.updated', properties: { info } });
  const script = { id: 'activity', callID: 'script', messageID, namespace: 'openchamber', name: 'execute', input: { code: 'run()' }, started: 2 };
  history.tool(sessionID, script, directory);
  const child = { ...script, namespace: 'openchamber_commands', name: 'exec_command', input: { cmd: 'build' }, metadata: { codeModeParent: 'script' } };
  history.tool(sessionID, { ...child, id: 'done', callID: 'done', completed: 3, result: { content: [{ type: 'text', text: 'saved' }] } }, directory);
  history.tool(sessionID, { ...child, id: 'interrupted', callID: 'interrupted' }, directory);
  history.tool(sessionID, { ...child, id: 'other', callID: 'other', metadata: { codeModeParent: 'unrelated' } }, directory);
  const message: MessageRecord = { info, parts: [{
    id: 'script', sessionID, messageID, type: 'tool', callID: 'script', tool: 'openchamber_execute',
    state: { status: 'error', input: {}, error: 'Tool execution interrupted: openchamber_execute', errorType: 'aborted', time: { start: 1, end: 5 } },
  }] };
  const merged = history.mergeMessages([message], false)[0];
  assert.equal(merged?.parts[0]?.id, 'script');
  const saved = history.message(sessionID, messageID);
  assert.equal(saved?.parts[0]?.id, 'host_tool_activity');
  for (const row of [merged, saved]) {
    assert.deepEqual(row?.parts.map(p => p.type === 'tool' && p.state.status), ['error', 'completed', 'error', 'running']);
    const done = row?.parts[1];
    assert.equal(done?.type === 'tool' && done.state.status === 'completed' && done.state.output, 'saved');
    const interrupted = row?.parts[2];
    assert.equal(interrupted?.type === 'tool' && interrupted.state.status === 'error' && interrupted.state.errorType, 'aborted');
  }
  assert.deepEqual(history.mergeMessages([message])[0], merged);
});
