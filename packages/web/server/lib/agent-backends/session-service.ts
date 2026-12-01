import type { SessionPayload, createOpenChamberSessionService } from '../openchamber-sessions/routes.js';
import type { BackendRegistry } from './registry.js';
import type { ConversationInput } from './conversation-input.js';
import { asNonEmptyString } from '../shared/guards.js';
import { createMessageId } from '../dispatch-results/runtime.js';
import { resolveRequestedModel } from '../openchamber-sessions/requested-model.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { CHATS_SCOPE_PUBLIC_ID, type createChatsScope } from '../scheduled-tasks/chats-scope.js';
import { resolveRequestedDirectory, type DirectoryResolverOptions } from '../openchamber-sessions/directory.js';

interface Options {
  openCode: ReturnType<typeof createOpenChamberSessionService>;
  registry: BackendRegistry;
  syncKnowledge(sessionID: string, directory: string): Promise<boolean>;
  chatsScope: ReturnType<typeof createChatsScope>;
  deliver: ConversationInput['deliver'];
  directories: DirectoryResolverOptions;
}

export function createBackendSessionService({ openCode, registry, syncKnowledge, chatsScope, deliver, directories }: Options) {
  const selection = async (sessionID: string, payload: SessionPayload) => {
    const api = registry.forSession(sessionID).conversations({});
    const requested = resolveRequestedModel(payload);
    const variant = asNonEmptyString(payload.variant);
    const session = await api.get(sessionID);
    const model = { providerID: session.model?.providerID ?? registry.forSession(sessionID).id, id: requested?.modelID ?? session.model?.id ?? '' };
    if (requested || variant) await api.model(sessionID, { ...model, ...variant && { variant } });
    return { providerID: model.providerID, modelID: model.id };
  };
  const sendNative = async (sessionID: string, payload: SessionPayload) => {
    if (payload.goal) throw new OpenChamberControlError('This backend does not support goal mode', 400);
    const adapter = registry.forSession(sessionID);
    const api = adapter.conversations({});
    const session = await api.get(sessionID);
    const prompt = asNonEmptyString(payload.prompt);
    if (!prompt) throw new OpenChamberControlError('prompt is required', 400);
    const model = await selection(sessionID, payload);
    let cursor: string | undefined;
    let baselineAssistantMessageId: string | undefined;
    do {
      const page = await api.messages(sessionID, { limit: 100, order: 'desc', cursor });
      baselineAssistantMessageId = page.items.find(item => item.info.role === 'assistant')?.info.id;
      cursor = page.cursor.next;
    } while (!baselineAssistantMessageId && cursor);
    if (session.time.archived) await adapter.archive.setArchived(sessionID, false);
    await syncKnowledge(sessionID, session.directory);
    const sender = asNonEmptyString(payload.promptedBySessionId);
    await deliver(sessionID, session.directory, { type: 'prompt', prompt: { id: asNonEmptyString(payload.messageId) ?? createMessageId(Date.now()), text: prompt, files: [], context: [], agents: [], skills: [], ...sender && { metadata: { openchamber: { promptedBy: { sessionID: sender } } } } }, source: sender ? 'agent' : 'user' });
    return { action: 'send' as const, sessionId: sessionID, directory: session.directory, model, agent: session.agent ?? adapter.id, promptDispatched: true, dispatchedAsCommand: false,
      ...baselineAssistantMessageId && { baselineAssistantMessageId } };
  };
  return {
    ...openCode,
    async create(payload: SessionPayload = {}, options: Parameters<typeof openCode.create>[1] = {}) {
      await registry.ready;
      const adapter = registry.forInput(payload);
      if (adapter.id === 'opencode') return openCode.create(payload, options);
      if (payload.goal) throw new OpenChamberControlError('This backend does not support goal mode', 400);
      if (payload.worktree || payload.pullRequest || options.operatorParentId) throw new OpenChamberControlError('This backend does not support worktree creation or child sessions', 400);
      const chats = (payload.projectId ?? payload.projectID) === CHATS_SCOPE_PUBLIC_ID;
      if (chats && asNonEmptyString(payload.directory)) throw new OpenChamberControlError('Provide only one of projectId or directory', 400);
      const resolved = chats ? { ok: true as const, directory: await chatsScope.createChatDirectory() } : await resolveRequestedDirectory({ ...directories, payload });
      if (!resolved.ok) throw new OpenChamberControlError(resolved.error, resolved.status || 400);
      const directory = resolved.directory;
      const title = asNonEmptyString(payload.title);
      let session;
      try { session = await adapter.conversations({ directory }).create({ ...title && { title } }); }
      catch (error) { if (chats) await chatsScope.discardChatDirectory(directory); throw error; }
      const model = await selection(session.id, payload);
      if (asNonEmptyString(payload.prompt)) return sendNative(session.id, payload);
      return { sessionId: session.id, directory, model, agent: session.agent ?? adapter.id, promptDispatched: false, dispatchedAsCommand: false, ...title && { title } };
    },
    async send(sessionID: string | undefined, payload: SessionPayload | null | undefined) {
      await registry.ready;
      return registry.forSession(sessionID).id === 'opencode' ? openCode.send(sessionID, payload) : sendNative(asNonEmptyString(sessionID) ?? '', payload ?? {});
    },
    async fork(sessionID: string | undefined, payload: SessionPayload | null | undefined) {
      await registry.ready;
      if (registry.forSession(sessionID).id === 'opencode') return openCode.fork(sessionID, payload);
      const sourceID = asNonEmptyString(sessionID) ?? '';
      const input = payload ?? {};
      const session = await registry.forSession(sourceID).conversations({}).fork(sourceID, asNonEmptyString(input.messageId) ?? undefined);
      return { ...await sendNative(session.id, input), action: 'fork' as const, sourceSessionId: sourceID };
    },
    queueBackend: (sessionID: string) => registry.forSession(sessionID).id === 'opencode' ? undefined : ({
      isIdle: async () => { const api = registry.forSession(sessionID).conversations({}); await api.get(sessionID); return !(await api.statuses())[sessionID]; },
    }),
  };
}
