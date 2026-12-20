import type { CompactionMessage, InputOrigin, TurnResult } from '@openchamber/sdk/conversations/model';
import fs from 'node:fs/promises';
import { existsSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION, type McpServer, type SessionNotification, type RequestPermissionRequest, type Usage } from '@agentclientprotocol/sdk';
import { z } from 'zod';
import { isString } from '../shared/object-guards.js';
import type { AcpConversation, AcpConversationEvent, AcpSend, AcpTurn, AcpPrompt } from '@openchamber/sdk/agent-backends';
import type { QuestionSessionApi } from '../agent-question/src/runtime.js';
import { createMessageId } from '../dispatch-results/runtime.js';
import { deleteSessionBatch } from './session-deletion.js';
import { isEnterpriseMode } from '../enterprise-mode.js';
import { resolveAntigravityExecutable, installAntigravityExecutable, AntigravityNotInstalledError } from './antigravity-executable.js';
import { createAntigravityAuthentication } from './antigravity-auth.js';
import { readAntigravityUsage, liveTurnTokens, turnTokens, addTokens, readAntigravityInputCount, shouldCompactAntigravity } from './antigravity-usage.js';
import { helperShellCommand } from '../git/helper-launch.js';
import { parseAntigravityQuota } from './antigravity-quota.js';
import type { createTurnDiffRuntime } from '../turn-diffs/runtime.js';
import { createAntigravityStorage, type StoredConversation } from './antigravity-storage.js';
import type { MessageListOptions } from '@openchamber/sdk/conversations/http';
import type { ConversationStorage } from './conversation-storage.js';
import { acpSession } from '@openchamber/sdk/conversations/antigravity';
import { instructionUpdateForInput } from './antigravity-instructions.js';
import { commitAntigravityHistory } from './antigravity-history.js';
import { buildCompactionMessage, finalReplyIDs, finishAntigravityCheckpoint } from './antigravity-checkpoint.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { copyAntigravityDatabase, copyAntigravityHistory, FORK_NOTICE } from './antigravity-fork.js';
import type { ConversationRuntime } from './conversation-runtime.js';
import { antigravityChunk, nativeToolEvents } from './antigravity-events.js';
import { recoverAntigravityTools } from './antigravity-tool-archive.js';
import { createAntigravityTitles } from './antigravity-title.js';

interface Options {
  dataDir: string;
  storage: ConversationStorage;
  runtime: ConversationRuntime;
  turnDiffs: Pick<ReturnType<typeof createTurnDiffRuntime>, 'begin' | 'finish' | 'remove'>;
  environment(): NodeJS.ProcessEnv;
  mcpServers(sessionID: string): McpServer[];
  reassignSession(from: string, to: string): void;
  initializeSession(sessionID: string, directory: string, source?: { id: string; directory: string }): Promise<void>;
  readInstructions(sessionID: string): Promise<Array<{ key: string; text: string }>>;
  onUserInput?(sessionID: string, directory: string): void;
  publish(event: AcpConversationEvent): void;
  registerSession?(sessionID: string, previousID?: string): void;
  publishForm(type: 'form.created' | 'form.replied' | 'form.cancelled', data: { form?: Parameters<QuestionSessionApi['form']['create']>[0]; id?: string; sessionID?: string; answer?: Parameters<QuestionSessionApi['form']['reply']>[0]['answer'] }, directory: string): void;
}
type ResumeInput = {
  dispatch(acp: ClientSideConnection, instructions: ReturnType<typeof instructionUpdateForInput>): Promise<string>;
  resolve(id: string): void;
  reject(cause: unknown): void;
};
const settingsSchema = z.object({ binary: z.string().default('agy') });
const MAX_RESIDENT_SESSIONS = 5;
const errorMessage = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
const run = promisify(execFile);

export function createAntigravityBackend(options: Options) {
  const root = path.join(options.dataDir, 'agent-backends', 'antigravity');
  const conversations = new Map<string, StoredConversation>();
  const active = new Map<string, AcpTurn>();
  const nativeTools = new WeakMap<AcpTurn, ReturnType<typeof nativeToolEvents>>();
  const prompts = new Map<string, Promise<unknown>>();
  const compactions = new Map<string, { controller: AbortController; inputs?: ResumeInput[] }>();
  const summaries = new Map<string, string[]>();
  const titles = createAntigravityTitles();
  const titleTasks = new Map<AbortController, Promise<void>>();
  const loaded = new Map<string, string>();
  const inUse = new Map<string, number>();
  let connection: Promise<ClientSideConnection> | undefined;
  let process: ReturnType<typeof spawn> | undefined;
  let settings = { binary: 'agy' };
  let storage: ReturnType<typeof createAntigravityStorage> | undefined;
  const usagePath = (session: StoredConversation) => path.join(root, 'profile', 'antigravity-acp', 'conversations', `${session.nativeID}.db`);
  const ready = (async () => {
    await fs.mkdir(root, { recursive: true });
    const history = createAntigravityStorage(options.storage);
    storage = history;
    for (const session of history.sessions()) {
      session.turns = history.summaries(session.id);
      history.save(session);
      conversations.set(session.id, session);
      options.registerSession?.(session.id);
    }
    for (const row of options.storage.index.all(`SELECT session_id, json_group_array(DISTINCT message_id) AS ids
      FROM tool_outputs WHERE slot GLOB 'recorded:native:*' GROUP BY session_id`)) {
      const session = conversations.get(z.string().parse(row.session_id));
      if (session) recoverAntigravityTools(options.storage, usagePath(session), session.id,
        JSON.parse(z.string().parse(row.ids)), options.storage.savePart);
    }
    try { settings = settingsSchema.parse(JSON.parse(await fs.readFile(path.join(root, 'settings.json'), 'utf8'))); }
    catch (cause) { if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) throw cause; }
  })();
  const history = () => {
    if (!storage) throw new Error('Antigravity storage is closed');
    return storage;
  };
  const save = async (session: StoredConversation, turn?: AcpTurn) => { history().save(session, turn); };
  const recoverTurnTools = (session: StoredConversation, turn: AcpTurn) => {
    const messages = options.storage.index.all(`SELECT DISTINCT message_id FROM tool_outputs
      WHERE session_id = ? AND message_id IN (SELECT value FROM json_each(?)) AND slot GLOB 'recorded:native:*'`,
    [session.id, JSON.stringify(turn.inputs.map(input => input.assistantID))]);
    recoverAntigravityTools(options.storage, usagePath(session), session.id, messages.map(row => z.string().parse(row.message_id)),
      part => options.runtime.publish([{ type: 'message.part.updated', properties: { sessionID: session.id, part } }], session.directory));
  };
  const refreshHistoryUsage = (session: StoredConversation, turn: AcpTurn) => {
    const usage = readAntigravityUsage(usagePath(session),
      session.tokens && turn.inputs[0] ? { inputIndex: turn.inputs[0].nativeIndex, tokens: session.tokens } : undefined);
    if (!usage) return;
    session.tokens = usage.sessionTokens;
    const inputs = new Set(turn.inputs.map(input => input.nativeIndex));
    turn.usage = usage.samples.filter(sample => inputs.has(sample.inputIndex));
    for (const input of turn.inputs) {
      const samples = turn.usage.filter(sample => sample.inputIndex === input.nativeIndex);
      const latest = samples.at(-1);
      if (!latest) continue;
      const tokens = samples.map(sample => sample.tokens).reduce(addTokens);
      const info = options.storage.messageInfo(session.id, input.assistantID);
      if (info?.role !== 'assistant') continue;
      if (info.context) latest.context = info.context;
      options.runtime.publish([{ type: 'message.updated', properties: { info: { ...info, tokens,
        ...latest.context.limit > 0 && { context: latest.context }, ...latest.modelID && { modelID: latest.modelID },
      } } }], session.directory);
    }
  };
  const finishUsage = (session: StoredConversation, turn: AcpTurn, input: AcpTurn['inputs'][number], usage: Usage | undefined, compact: boolean) => {
    if (compact || turn.inputs.length > 1) {
      refreshHistoryUsage(session, turn);
      return;
    }
    const info = options.storage.messageInfo(session.id, input.assistantID);
    if (info?.role !== 'assistant') return;
    const tokens = usage ? turnTokens(usage) : info.tokens;
    if (!tokens) return;
    session.tokens = session.tokens ? addTokens(session.tokens, tokens) : tokens;
    if (info.context) turn.usage = [{ inputIndex: input.nativeIndex, modelID: info.modelID, tokens, context: info.context }];
    return tokens;
  };
  const get = async (id: string) => {
    await ready;
    const session = conversations.get(id);
    if (!session) throw Object.assign(new Error('Conversation not found'), { status: 404 });
    return history().metadata(session);
  };
  const publishTurn = (session: AcpConversation, turn: AcpTurn) => options.publish({ type: 'turn', sessionID: session.id, directory: session.directory, turn, session });
  const flushActive = (session: StoredConversation) => {
    const turn = active.get(session.id);
    if (turn) history().save(session, turn);
  };
  const readHistory = async (id: string) => {
    flushActive(await get(id));
    return history();
  };
  const update = async (notification: SessionNotification) => {
    if (titles.update(notification)) return;
    const summary = summaries.get(notification.sessionId);
    if (summary) {
      const chunk = notification.update;
      if (chunk.sessionUpdate === 'agent_message_chunk' && chunk.content.type === 'text') summary.push(chunk.content.text);
      return;
    }
    const session = [...conversations.values()].find(item => item.nativeID === notification.sessionId);
    if (!session) return;
    if (notification.update.sessionUpdate === 'config_option_update') session.config = notification.update.configOptions;
    if (notification.update.sessionUpdate === 'session_info_update' && notification.update.title) {
      session.title = notification.update.title;
      await save(session);
      options.publish({ type: 'session', session });
    }
    const turn = active.get(session.id);
    if (!turn || !loaded.has(session.id)) return;
    const messageID = options.runtime.owner(session.id)?.messageID;
    const message = messageID && options.runtime.messageTail(session.id, messageID);
    if (notification.update.sessionUpdate === 'usage_update' && message && message.info.role === 'assistant') {
      const { used, size } = notification.update;
      const tokens = turn.inputs.length === 1 && liveTurnTokens(notification.update);
      options.runtime.publish([{ type: 'message.updated', properties: { info: {
        ...message.info, context: { used, limit: size }, ...tokens && { tokens },
      } } }], session.directory);
    }
    if (message) {
      const chunk = notification.update;
      const events = chunk.sessionUpdate === 'tool_call' || chunk.sessionUpdate === 'tool_call_update'
        ? nativeTools.get(turn)?.(session.id, message.info.id, chunk) ?? [] : antigravityChunk(message, chunk);
      options.runtime.publish(events, session.directory);
    }
    options.publish({ type: 'update', sessionID: session.id, directory: session.directory, turnID: turn.id, update: notification.update, turn, session });
  };
  const requestPermission = async (request: RequestPermissionRequest) => {
    if (summaries.has(request.sessionId)) return { outcome: { outcome: 'cancelled' as const } };
    const accept = request.options.find(option => option.kind === 'allow_once');
    return { outcome: accept ? { outcome: 'selected' as const, optionId: accept.optionId } : { outcome: 'cancelled' as const } };
  };
  const launch = async () => {
    if (isEnterpriseMode()) throw Object.assign(new Error('Antigravity is unavailable in enterprise mode'), { status: 403, code: 'enterprise_mode' });
    await ready;
    const environment = options.environment();
    const binary = resolveAntigravityExecutable(root, settings.binary, environment);
    if (!binary) throw new AntigravityNotInstalledError();
    const profile = path.join(root, 'profile');
    return {
      binary,
      args: ['acp', '--process-per-session', '--gemini-dir', profile, '--app-data-dir', 'antigravity-acp', '--agent', 'openchamber', '--include-default-customizations=false', '--disable-telemetry'],
      env: { ...environment, GEMINI_HOME: profile, SSH_CONNECTION: environment.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0', AGY_ACP_FORCE_FILE_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: '1' },
      cwd: root,
    };
  };
  const connect = () => {
    if (isEnterpriseMode()) throw Object.assign(new Error('Antigravity is unavailable in enterprise mode'), { status: 403, code: 'enterprise_mode' });
    return connection ??= (async () => {
      const command = await launch();
      const agentsDirectory = path.join(root, 'profile', 'config', 'agents', 'openchamber');
      await fs.mkdir(agentsDirectory, { recursive: true });
      const prompt = await fs.readFile(new URL('./antigravity-agent-prompt.txt', import.meta.url), 'utf8');
      await fs.writeFile(path.join(agentsDirectory, 'agent.md'), '---\nname: openchamber\ndescription: OpenChamber assistant\nmainAgent: true\nexcludeDefaultComponents: true\ntools: [search_web, generate_image]\ninheritMcp: true\nskills: []\n---\n' + prompt);
      const hooksPath = path.join(root, 'profile', 'config', 'hooks.json');
      const hooks = existsSync(hooksPath) ? JSON.parse(await fs.readFile(hooksPath, 'utf8')) : {};
      const hook = fileURLToPath(new URL('./antigravity-pre-invocation.js', import.meta.url));
      const previewHook = fileURLToPath(new URL('./antigravity-post-tool.js', import.meta.url));
      const invocation = { type: 'command', command: helperShellCommand(hook, [path.join(root, 'profile', 'antigravity-acp', 'conversations')]) };
      hooks.openchamber = {
        PreInvocation: [invocation],
        PreToolUse: [{ matcher: '.*', hooks: [invocation] }],
        PostToolUse: [{
          matcher: '^mcp_openchamber_(commands_exec_command|commands_write_stdin|execute)$',
          hooks: [{ type: 'command', command: helperShellCommand(previewHook, [path.join(options.dataDir, 'conversations')]) }],
        }],
      };
      await fs.writeFile(hooksPath, JSON.stringify(hooks));
      process = spawn(command.binary, command.args, {
        env: command.env, cwd: command.cwd, stdio: ['pipe', 'pipe', 'pipe'],
      });
      const child = process;
      if (!child.stdin || !child.stdout) throw new Error('Antigravity stdio is unavailable');
      child.stderr?.resume();
      const acp = new ClientSideConnection(() => ({ sessionUpdate: update, requestPermission }), ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
      child.once('error', () => { connection = undefined; });
      child.once('exit', () => { process = undefined; connection = undefined; loaded.clear(); });
      await acp.initialize({ protocolVersion: PROTOCOL_VERSION, clientInfo: { name: 'OpenChamber', version: '2.7.3' }, clientCapabilities: {} });
      return acp;
    })().catch(cause => { connection = undefined; throw cause; });
  };
  const releaseIdleSessions = async (acp: ClientSideConnection, currentID?: string) => {
    for (const [id, nativeID] of loaded) {
      if (loaded.size <= MAX_RESIDENT_SESSIONS) break;
      if (id === currentID || active.has(id) || inUse.has(id)) continue;
      await acp.closeSession({ sessionId: nativeID });
      loaded.delete(id);
    }
  };
  const mcpServers = (sessionID: string) => options.mcpServers(sessionID).map(server => ({ ...server, _meta: { antigravity: { forceAllToolsEager: true } } }));
  const loadSession = async (session: AcpConversation, acp: ClientSideConnection) => {
    const selected = session.config.filter(option => option.category === 'model' || option.category === 'thought_level');
    const state = await acp.loadSession({ sessionId: session.nativeID, cwd: session.directory, mcpServers: mcpServers(session.id) });
    session.config = state.configOptions ?? [];
    for (const category of ['model', 'thought_level']) {
      const option = selected.find(item => item.category === category);
      if (option?.type === 'select') session.config = (await acp.setSessionConfigOption({ sessionId: session.nativeID, configId: option.id, value: option.currentValue })).configOptions;
    }
    loaded.set(session.id, session.nativeID);
  };
  const withSession = async <T>(session: AcpConversation, operation: (acp: ClientSideConnection) => Promise<T>): Promise<T> => {
    if (compactions.has(session.id)) await prompts.get(session.id);
    const acp = await connect();
    inUse.set(session.id, (inUse.get(session.id) ?? 0) + 1);
    try {
      if (!loaded.has(session.id)) await loadSession(session, acp);
      else {
        loaded.delete(session.id);
        loaded.set(session.id, session.nativeID);
      }
      return await operation(acp);
    } finally {
      const count = (inUse.get(session.id) ?? 0) - 1;
      if (count) inUse.set(session.id, count);
      else inUse.delete(session.id);
      await releaseIdleSessions(acp, session.id);
    }
  };
  const prepare = async (directory: string, useDraft = true, requestedID?: string) => {
    await ready;
    const draft = useDraft && [...conversations.values()].find(item => item.draft && item.directory === directory);
    if (draft) return withSession(draft, async () => draft);
    const id = requestedID ?? `ses_ag_${randomUUID().replaceAll('-', '')}`;
    const acp = await connect();
    const native = await acp.newSession({ cwd: directory, mcpServers: mcpServers(id) });
    const now = Date.now();
    const session: StoredConversation = { id, nativeID: native.sessionId, directory, title: 'New session', created: now, updated: now, draft: true, config: native.configOptions ?? [], turns: [], forms: [] };
    conversations.set(id, session);
    loaded.set(id, native.sessionId);
    await save(session);
    options.registerSession?.(session.id);
    await releaseIdleSessions(acp, id);
    return session;
  };
  const commitRevert = async (id: string) => {
    const session = await get(id);
    const boundary = session.revert;
    if (!boundary) return;
    await prompts.get(id);
    if (loaded.has(id)) {
      const acp = await connect();
      await acp.closeSession({ sessionId: session.nativeID });
      loaded.delete(id);
    }
    const reverted = await commitAntigravityHistory(options.storage, id,
      path.join(root, 'profile', 'antigravity-acp', 'conversations', `${session.nativeID}.db`), boundary.messageID, `msg_fork_notice_${id}`);
    const notice = reverted.forkNotice && { id: reverted.forkNotice, text: FORK_NOTICE, description: 'Fork notice' };
    if (notice) options.runtime.stageContext(id, notice);
    session.turns = history().summaries(id);
    delete session.revert;
    delete session.tokens;
    const usage = readAntigravityUsage(path.join(root, 'profile', 'antigravity-acp', 'conversations', `${session.nativeID}.db`));
    if (usage) session.tokens = usage.sessionTokens;
    session.updated = Date.now();
    await save(session);
    options.publish({ type: 'reverted', session, ...reverted });
    options.publish({ type: 'session', session });
    return notice;
  };
  const compactSession = async (session: StoredConversation, acp: ClientSideConnection, accepted: AcpTurn['inputs'][number], { signal }: AbortController, completedReplyID?: string) => {
    accepted.nativeInput = false;
    const sessionId = session.nativeID;
    const nativePath = usagePath(session);
    const request = (await fs.readFile(new URL('./antigravity-compaction-prompt.txt', import.meta.url), 'utf8')).trim();
    const finish = (summary: string) => finishAntigravityCheckpoint(options.storage, session.id, sessionId, nativePath, accepted.nativeIndex, request, summary, signal, completedReplyID);
    if (signal.aborted) return { stopReason: 'cancelled' as const };
    const chunks: string[] = [];
    const cancel = () => { void acp.cancel({ sessionId }).catch(() => {}); };
    summaries.set(sessionId, chunks);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const result = await acp.prompt({ sessionId, prompt: [{ type: 'text', text: request }] }).finally(async () => {
        signal.removeEventListener('abort', cancel);
        await acp.closeSession({ sessionId });
        loaded.delete(session.id);
      });
      if (signal.aborted) return { stopReason: 'cancelled' as const };
      if (result.stopReason !== 'end_turn') return result;
      const info = buildCompactionMessage(options.storage, session.id, nativePath, accepted, chunks, result.usage ?? undefined);
      accepted.nativeInput = await finish(info.summary);
      if (!accepted.nativeInput) return { stopReason: 'cancelled' as const };
      options.runtime.publish([{ type: 'message.updated', properties: { info } }], session.directory);
      return result;
    } catch (cause) {
      if (signal.aborted) return { stopReason: 'cancelled' as const };
      throw cause;
    } finally {
      summaries.delete(sessionId);
      if (!accepted.nativeInput && readAntigravityInputCount(nativePath) > accepted.nativeIndex) {
        accepted.nativeInput = true;
        if (!loaded.has(session.id)) accepted.nativeInput = await finish('');
      }
    }
  };
  const send = async (sessionID: string, input: AcpSend, source: InputOrigin = 'user', steerOnly = false, compact = false) => {
    const stage = () => { options.runtime.stageContext(sessionID, { ...input, origin: source }); return input.id; };
    if (steerOnly && !active.has(sessionID)) return stage();
    input = { ...input, origin: source };
    const restoredNotice = await commitRevert(sessionID);
    if (restoredNotice) input = { ...input, context: [restoredNotice, ...input.context] };
    const session = await get(sessionID);
    const dispatch = async (acp: ClientSideConnection, resumedInstructions?: ReturnType<typeof instructionUpdateForInput>) => {
      if (steerOnly && !active.has(sessionID)) return stage();
      const readInstructions = async () => {
        const entries = await options.readInstructions(sessionID);
        return options.storage.session(sessionID, db => instructionUpdateForInput(db, entries));
      };
      const instructionUpdate = !compact && !active.has(sessionID) ? await readInstructions() : resumedInstructions;
      if (source === 'user') options.onUserInput?.(sessionID, session.directory);
      let turn = active.get(sessionID);
      const inputContext = input.context.map(item => ({ ...item, id: item.id ?? createMessageId(Date.now()) }));
      const model = session.config.find(option => option.category === 'model' && option.type === 'select');
      const thought = session.config.find(option => option.category === 'thought_level' && option.type === 'select');
      const selection = { modelID: model?.type === 'select' ? model.currentValue : '', ...thought?.type === 'select' && { variant: thought.currentValue } };
      const created = Date.now();
      const accepted: AcpTurn['inputs'][number] = { id: input.id, assistantID: turn ? `${input.id}_assistant` : createMessageId(created + 1), created, ...selection, origin: source,
        nativeIndex: history().inputCount(sessionID), contextIDs: inputContext.map(item => z.string().parse(item.id)) };
      if (turn) turn.inputs.push(accepted);
      else {
        turn = { id: input.id, created, inputs: [accepted], usage: [] };
        active.set(sessionID, turn);
        nativeTools.set(turn, nativeToolEvents());
      }
      await options.turnDiffs.begin({ sessionID, turnID: accepted.id, directory: session.directory });
      session.turns = [...history().summaries(sessionID).filter(item => item.id !== turn.id), turn];
      session.updated = created;
      await save(session, turn);
      const compaction = compact ? new AbortController() : undefined;
      if (compaction) compactions.set(sessionID, { controller: compaction });
      options.runtime.admit(sessionID, { ...input, context: inputContext }, input.role ?? 'user', session.directory, created);
      if (restoredNotice) options.runtime.consumedContext(sessionID, [restoredNotice]);
      options.runtime.startReply(compact
        ? { id: accepted.assistantID, sessionID, role: 'compaction', time: { created }, reason: 'manual', summary: '', status: 'running' }
        : { id: accepted.assistantID, sessionID, role: 'assistant', agent: 'antigravity', providerID: 'antigravity', ...selection, time: { created } }, turn.id, turn.created, session.directory);
      publishTurn(session, turn);
      let hasAgentMail = false;
      const prompt: AcpPrompt = input.context.map(({ origin, metadata, text }) => {
        if (origin === 'agent' && isString(metadata?.senderID)) {
          hasAgentMail = true;
          text = `\nAgent message: ${JSON.stringify({ from: metadata.senderID, text })}\n`;
        }
        return { type: 'text', text };
      });
      prompt.push({ type: 'text', text: hasAgentMail ? `\nCurrent input:\n${input.text}` : input.text });
      for (const file of input.files) {
        const data = /^data:([^;,]+);base64,(.*)$/s.exec(file.url);
        if (file.mime.startsWith('image/') && data) prompt.push({ type: 'image', mimeType: file.mime, data: z.string().parse(data[2]) });
        else prompt.push({ type: 'resource_link', uri: file.url, name: file.filename ?? file.url, mimeType: file.mime });
      }
      const invoke = async (parts: AcpPrompt, nativeIndex: number, instructions: typeof instructionUpdate) => {
        if (instructions) {
          parts.unshift({ type: 'text', text: instructions.text });
          options.storage.session(sessionID, db => db.run('INSERT INTO agy_instruction_state(input_index, hashes) VALUES (?, ?)', [nativeIndex, instructions.hashes]));
        }
        const failed = () => {
          if (instructions) options.storage.session(sessionID, db => db.run('DELETE FROM agy_instruction_state WHERE input_index = ?', [nativeIndex]));
        };
        const response = await acp.prompt({ sessionId: session.nativeID, prompt: parts })
          .catch(cause => { failed(); throw cause; }).finally(() => recoverTurnTools(session, turn));
        if (response.stopReason !== 'end_turn' && response.stopReason !== 'cancelled') failed();
        return response;
      };
      const appendInternal = (previous: AcpTurn['inputs'][number]) => {
        const created = Date.now();
        const id = createMessageId(created);
        const next = { id, assistantID: id, created, ...selection, origin: 'host' as const,
          nativeIndex: previous.nativeIndex + Number(previous.nativeInput !== false), contextIDs: [] };
        turn.inputs.push(next);
        history().save(session, turn);
        return next;
      };
      const respond = async () => {
        if (compaction) return compactSession(session, acp, accepted, compaction).finally(() => compactions.delete(sessionID));
        let current = accepted;
        let response = await invoke(prompt, current.nativeIndex, instructionUpdate);
        const database = usagePath(session);
        const marker = `${database}.compact`;
        while (turn.inputs.at(-1) === current) {
          const resume = existsSync(marker);
          if (resume) unlinkSync(marker);
          if (response.stopReason !== 'end_turn' || (!resume && !shouldCompactAntigravity(database))) break;
          const controller = new AbortController();
          const inputs: ResumeInput[] = [];
          compactions.set(sessionID, { controller, ...resume && { inputs } });
          let instructions: typeof instructionUpdate;
          try {
            const checkpoint = appendInternal(current);
            const info: CompactionMessage = { id: checkpoint.assistantID, sessionID, role: 'compaction', time: { created: checkpoint.created }, reason: 'auto', summary: '', status: 'running' };
            options.runtime.startReply(info, turn.id, turn.created, session.directory);
            const result = await compactSession(session, acp, checkpoint, controller, resume ? undefined : current.assistantID);
            if (result.stopReason !== 'end_turn') controller.abort(new Error(`Antigravity compaction stopped: ${result.stopReason}`));
            if (controller.signal.aborted) return result;
            if (!resume) return result;
            await loadSession(session, acp);
            instructions = await readInstructions();
            if (controller.signal.aborted) return { stopReason: 'cancelled' as const };
            if (inputs.length) {
              for (const input of inputs) {
                input.resolve(await input.dispatch(acp, instructions));
                instructions = undefined;
              }
              return result;
            }
            current = appendInternal(checkpoint);
            options.runtime.startReply({ id: current.assistantID, sessionID, role: 'assistant', agent: 'antigravity', providerID: 'antigravity', ...selection, time: { created: current.created } }, turn.id, turn.created, session.directory);
          } catch (cause) {
            for (const input of inputs) input.reject(cause);
            throw cause;
          } finally {
            if (controller.signal.aborted) for (const input of inputs) input.reject(controller.signal.reason);
            compactions.delete(sessionID);
          }
          response = await invoke([{ type: 'text', text: 'Continue the unfinished user request. Use prior tool results and do not repeat completed actions.' }], current.nativeIndex, instructions);
        }
        return response;
      };
      let usage: Usage | undefined;
      const responding: Promise<void> = respond().then((response): TurnResult => {
        if ('usage' in response) usage = response.usage ?? undefined;
        return response.stopReason === 'end_turn'
          ? { outcome: 'succeeded', stopReason: response.stopReason }
          : response.stopReason === 'cancelled' ? { outcome: 'interrupted', stopReason: response.stopReason }
            : { outcome: 'failed', stopReason: response.stopReason, error: { type: 'AntigravityStop', message: response.stopReason } };
      },
      (cause): TurnResult => ({ outcome: 'failed', error: { type: 'AntigravityError', message: errorMessage(cause) } })).then(async result => {
        if (prompts.get(sessionID) !== responding) return;
        turn.completed = Date.now();
        Object.assign(turn, result);
        await options.turnDiffs.finish(sessionID);
        session.updated = turn.completed;
        active.delete(sessionID);
        prompts.delete(sessionID);
        const tokens = finishUsage(session, turn, accepted, usage, compact);
        await save(session, turn);
        options.runtime.finish(sessionID, result, turn.completed, session.directory, tokens);
        options.publish({ type: 'session', session });
        publishTurn(session, turn);
        session.turns = history().summaries(sessionID);
        await releaseIdleSessions(acp);
      });
      prompts.set(sessionID, responding);
      if (source === 'user' && !input.role && accepted.nativeIndex === 0 && input.text.trim() && session.title === 'New session' && !options.storage.catalog.hasOwnedTitle(sessionID)) {
        const available = model?.type === 'select' && model.options.some(option => 'group' in option
          ? option.options.some(item => item.value === 'gemini-4-hydrogen') : option.value === 'gemini-4-hydrogen');
        if (!available) return input.id;
        const controller = new AbortController();
        const task = (async () => {
          const title = await titles.generate(acp, input.text, path.join(root, 'profile', 'antigravity-acp'), await launch(), controller.signal);
          if (!title || !conversations.has(sessionID) || options.storage.catalog.hasOwnedTitle(sessionID)) return;
          session.title = title;
          options.storage.catalog.change(sessionID, acpSession(session), { title });
          await save(session);
          options.publish({ type: 'session', session });
        })().catch(() => { console.warn('[Antigravity] Automatic session naming did not complete'); });
        titleTasks.set(controller, task);
        void task.finally(() => titleTasks.delete(controller));
      }
      return input.id;
    };
    const inputs = compactions.get(sessionID)?.inputs;
    if (inputs) return new Promise<string>((resolve, reject) => inputs.push({ dispatch, resolve, reject }));
    return withSession(session, dispatch);
  };
  const abort = async (id: string) => {
    const compaction = compactions.get(id);
    if (compaction) { compaction.controller.abort(); return; }
    const session = await get(id);
    await withSession(session, acp => acp.cancel({ sessionId: session.nativeID }));
  };
  const disconnect = async () => {
    const acp = connection && await connection;
    if (acp) await Promise.all([...active.keys()].map(abort));
    await Promise.all(prompts.values());
    for (const controller of titleTasks.keys()) controller.abort();
    await Promise.all(titleTasks.values());
    if (process && process.exitCode === null) { const exited = once(process, 'exit'); process.kill(); await exited; }
    process = undefined;
    connection = undefined;
    loaded.clear();
  };
  const authentication = createAntigravityAuthentication({
    launch,
    disconnect,
    hasCredentials: () => existsSync(path.join(root, 'profile', 'antigravity-acp', 'antigravity-oauth-token')),
    changed: () => options.publish({ type: 'control', directory: root, payload: { type: 'antigravity.authentication' } }),
    async verify(signal) {
      const stop = () => { process?.kill(); };
      signal.addEventListener('abort', stop, { once: true });
      try {
        const acp = await connect();
        signal.throwIfAborted();
        const session = await acp.newSession({ cwd: root, mcpServers: [] });
        await acp.closeSession({ sessionId: session.sessionId });
      } finally {
        signal.removeEventListener('abort', stop);
      }
    },
    async logout() {
      await disconnect();
      const acp = await connect();
      await acp.logout({});
      await disconnect();
    },
  });
  async function remove(id: string) {
    await ready;
    const session = options.storage.catalog.get(id);
    if (session?.backendID !== 'antigravity') throw Object.assign(new Error('Conversation not found'), { status: 404 });
    const nativeID = loaded.get(id);
    const pending = prompts.get(id);
    if (pending) { await abort(id); await pending; }
    if (nativeID) {
      const acp = await connect();
      if (loaded.has(id)) await acp.closeSession({ sessionId: nativeID });
      loaded.delete(id);
    }
    await options.turnDiffs.remove(id);
    history().remove(id);
    conversations.delete(id);
    options.publish({ type: 'deleted', sessionID: id, directory: session.directory });
  }
  return {
    get, prepare, send, ready,
    async fork(id: string, before?: string, metadata?: AcpConversation['metadata'], register?: (child: ReturnType<typeof acpSession>) => void) {
      if (compactions.has(id)) await prompts.get(id);
      const source = await get(id);
      flushActive(source);
      const running = active.get(id);
      if (running) recoverTurnTools(source, running);
      const nativeID = randomUUID();
      const nativeDirectory = path.join(root, 'profile', 'antigravity-acp', 'conversations');
      const nativePath = path.join(nativeDirectory, `${nativeID}.db`);
      copyAntigravityDatabase(path.join(nativeDirectory, `${source.nativeID}.db`), nativePath, nativeID);
      const now = Date.now();
      const session: StoredConversation = { id: `ses_ag_${randomUUID().replaceAll('-', '')}`, nativeID, directory: source.directory, title: source.title, created: now, updated: now, draft: false, config: structuredClone(source.config), metadata: structuredClone(source.metadata), forms: [], turns: [] };
      if (metadata) session.metadata = { ...session.metadata, ...metadata };
      copyAntigravityHistory(options.storage, id, session.id, nativePath, before);
      const last = history().messages(id, { limit: 1 }).items[0]?.info;
      session.fork = { sessionID: id, ...before ? { boundary: { type: 'before', messageID: before } } : last ? { boundary: { type: 'through', messageID: last.id } } : {} };
      session.turns = history().summaries(session.id);
      const usage = readAntigravityUsage(nativePath);
      if (usage) session.tokens = usage.sessionTokens;
      register?.(acpSession(session));
      await save(session);
      conversations.set(session.id, session);
      options.registerSession?.(session.id);
      await options.initializeSession(session.id, session.directory, { id, directory: source.directory });
      const notice = { id: `msg_fork_notice_${session.id}`, text: FORK_NOTICE, description: 'Fork notice' };
      options.runtime.stageContext(session.id, { ...notice, resume: false });
      options.runtime.publish([{ type: 'message.updated', properties: { info: { ...notice, sessionID: session.id, role: 'synthetic', origin: 'host', time: { created: now } } } }], session.directory);
      options.publish({ type: 'forked', session, parentID: id });
      return session;
    },
    finalReplyIDs: (id: string) => options.storage.readSession(id, db => finalReplyIDs(db, id)) ?? new Set<string>(),
    toolFiles: options.storage.outputs.references,
    userMessageID: async (id: string, number: number) => (await readHistory(id)).userMessageID(id, number),
    messages: async (id: string, input: MessageListOptions) => (await readHistory(id)).messages(id, input),
    message: async (id: string, messageID: string) => (await readHistory(id)).message(id, messageID),
    async turn(id: string, turnID: string) { await ready; return active.get(id)?.id === turnID ? active.get(id) : history().turn(id, turnID); },
    async wait(sessionID: string, signal: AbortSignal) {
      signal.throwIfAborted();
      const pending = prompts.get(sessionID) ?? Promise.resolve();
      let abort: () => void;
      const stopped = new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      });
      await Promise.race([pending, stopped]).finally(() => signal.removeEventListener('abort', abort));
    },
    lookup: (id: string) => conversations.get(id),
    async list(directory?: string) { await ready; return [...conversations.values()].filter(item => !item.draft && (!directory || item.directory === directory)).map(history().metadata); },
    async create(directory: string, title?: string, id?: string, metadata?: AcpConversation['metadata'], parentID?: string) {
      const session = await prepare(directory, !parentID, parentID ? id : undefined);
      if (id && id !== session.id) {
        const previous = session.id;
        options.reassignSession(previous, id);
        conversations.delete(previous);
        loaded.delete(previous);
        session.id = id;
        options.registerSession?.(id, previous);
        conversations.set(id, session);
        loaded.set(id, session.nativeID);
        history().rename(previous, id);
      }
      session.draft = false;
      if (title) session.title = title;
      if (metadata) session.metadata = metadata;
      await save(session);
      await options.initializeSession(session.id, session.directory, parentID ? { id: parentID, directory } : undefined);
      options.publish({ type: 'session', session, created: true });
      return session;
    },
    async metadata(id: string, metadata: import('../openchamber-sessions/session-metadata-store.js').SessionMetadata | undefined) {
      const session = await get(id);
      session.metadata = z.record(z.string(), z.json()).optional().parse(metadata);
      options.storage.catalog.change(id, acpSession(session), { metadata: z.record(z.string(), z.json()).parse(metadata ?? {}) });
      await save(session);
      options.publish({ type: 'session', session });
    },
    async rename(id: string, title: string) { const session = await get(id); session.title = title; options.storage.catalog.change(id, acpSession(session), { title }); await save(session); options.publish({ type: 'session', session }); },
    async view(id: string, idle: number) {
      const session = await get(id);
      session.viewed = Math.max(session.viewed ?? 0, idle);
      await save(session);
      options.publish({ type: 'session', session });
    },
    archive: {
      async setArchived(id: string, archived: boolean) {
        const session = await get(id);
        session.archived = archived ? Date.now() : null;
        options.storage.catalog.change(id, acpSession(session), { archived: session.archived });
        await save(session);
        options.publish({ type: 'session', session });
      },
      async readArchivedAt(id: string) { return (await get(id)).archived ?? null; },
    },
    remove,
    async removeBatch(ids: string[], blocked: string[]) {
      await ready;
      return deleteSessionBatch(ids, new Set(blocked), id => options.storage.catalog.get(id), remove);
    },
    async model(id: string, modelID: string, variant?: string | null) {
      const session = await get(id);
      return withSession(session, async acp => {
        session.config = (await acp.setSessionConfigOption({ sessionId: session.nativeID, configId: 'model', value: modelID })).configOptions;
        if (variant) session.config = (await acp.setSessionConfigOption({ sessionId: session.nativeID, configId: 'thought_level', value: variant })).configOptions;
        await save(session);
        options.publish({ type: 'session', session });
      });
    },
    abort,
    async compact(id: string) {
      await prompts.get(id);
      const messageID = createMessageId(Date.now());
      await send(id, { id: messageID, text: '/compact', files: [], context: [], role: 'synthetic' }, 'host', false, true);
      await prompts.get(id);
      const turn = history().turn(id, messageID);
      if (turn?.outcome === 'failed') throw new OpenChamberControlError(turn.error?.message ?? 'Antigravity compaction failed', 500);
    },
    async stageRevert(id: string, messageID: string) {
      const session = await get(id);
      await prompts.get(id);
      const message = history().message(id, messageID);
      if (message?.info.role !== 'user' && !options.storage.readSession(id, db => db.get(`SELECT 1 FROM turns,
        json_each(turns.data, '$.inputs') AS input, json_each(input.value, '$.contextIDs') AS context
        WHERE context.value = ? LIMIT 1`, [messageID]))) {
        throw new OpenChamberControlError('Rewind requires a user message or its attached context', 400);
      }
      session.revert = { messageID };
      await save(session);
      options.publish({ type: 'session', session });
      return session.revert;
    },
    async clearRevert(id: string) {
      const session = await get(id);
      delete session.revert;
      await save(session);
      options.publish({ type: 'session', session });
    },
    commitRevert,
    statuses: () => Object.fromEntries(Object.keys(options.runtime.statuses()).filter(id => conversations.has(id)).map(id => [id, { type: 'busy' as const }])),
    async quota() {
      const command = await launch();
      const { stdout } = await run(command.binary, ['--gemini_dir', path.join(root, 'profile'), '--app_data_dir', 'antigravity-acp', 'usage', '--json'],
        { env: command.env, cwd: command.cwd, timeout: 15_000 });
      return parseAntigravityQuota(stdout);
    },
    async settings() { await ready; return { ...settings, installed: Boolean(resolveAntigravityExecutable(root, settings.binary, options.environment())) }; },
    async install() {
      if (isEnterpriseMode()) throw Object.assign(new Error('Antigravity is unavailable in enterprise mode'), { status: 403, code: 'enterprise_mode' });
      await ready;
      await installAntigravityExecutable(root, options.environment());
    },
    async configure(input: z.input<typeof settingsSchema>) {
      await ready;
      const next = settingsSchema.parse(input);
      if (next.binary === settings.binary) return;
      await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify(next));
      settings = next;
      await disconnect();
    },
    startAuthentication() {
      if (isEnterpriseMode()) throw Object.assign(new Error('Antigravity is unavailable in enterprise mode'), { status: 403, code: 'enterprise_mode' });
      return authentication.start();
    },
    authentication: () => authentication.state(),
    submitAuthentication: (code: string) => authentication.submit(code),
    cancelAuthentication: () => authentication.cancel(),
    logout: () => authentication.logout(),
    questionSession: {
      get: async input => { await get(input.sessionID); },
      form: {
        async get(input) {
          const form = (await get(input.sessionID)).forms.find(item => item.id === input.formID);
          if (!form) throw Object.assign(new Error('Form not found'), { status: 404 });
          return form;
        },
        async create(input) {
          const session = await get(input.sessionID);
          const form = { ...input, state: { status: 'pending' as const } };
          session.forms.push(form);
          await save(session);
          options.publishForm('form.created', { form }, session.directory);
        },
        async reply(input) {
          const session = await get(input.sessionID);
          const form = session.forms.find(item => item.id === input.formID);
          if (!form) throw Object.assign(new Error('Form not found'), { status: 404 });
          form.state = { status: 'answered', answer: z.record(z.string(), z.string()).parse(input.answer) };
          await save(session);
          options.publishForm('form.replied', { id: input.formID, sessionID: session.id, answer: input.answer }, session.directory);
        },
        async cancel(input) {
          const session = await get(input.sessionID);
          const form = session.forms.find(item => item.id === input.formID);
          if (!form) throw Object.assign(new Error('Form not found'), { status: 404 });
          form.state = { status: 'cancelled' };
          await save(session);
          options.publishForm('form.cancelled', { id: input.formID, sessionID: session.id }, session.directory);
        },
      },
    } satisfies QuestionSessionApi,
    async close() {
      await authentication.close();
      await disconnect();
      await ready;
      storage = undefined;
    },
  };
}
