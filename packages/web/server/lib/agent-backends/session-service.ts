import type { SessionPayload, createOpenChamberSessionService } from '../openchamber-sessions/routes.js';
import type { BackendRegistry } from './registry.js';
import type { ConversationInput } from './conversation-input.js';
import type { Session } from '@openchamber/sdk/conversations/model';
import { asNonEmptyString } from '../shared/guards.js';
import { createMessageId } from '../dispatch-results/runtime.js';
import { resolveRequestedModel } from '../openchamber-sessions/requested-model.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { CHATS_SCOPE_PUBLIC_ID, type createChatsScope } from '../scheduled-tasks/chats-scope.js';
import { resolveRequestedDirectory, type DirectoryResolverOptions, type ResolvedDirectory } from '../openchamber-sessions/directory.js';
import { createSessionOperations, type PreparedSessionOperation, type SessionOperationsBackend } from './session-operations.js';

interface Options {
  openCode: ReturnType<typeof createOpenChamberSessionService>;
  registry: BackendRegistry;
  syncKnowledge(sessionID: string, directory: string): Promise<boolean>;
  chatsScope: ReturnType<typeof createChatsScope>;
  deliver: ConversationInput['deliver'];
  directories: DirectoryResolverOptions;
}

export function createBackendSessionService({ openCode, registry, syncKnowledge, chatsScope, deliver, directories }: Options) {
  const prepare = async (session: Session, payload: SessionPayload): Promise<PreparedSessionOperation> => {
    const adapter = registry.forSession(session.id);
    const api = adapter.conversations({ directory: session.directory });
    const requested = resolveRequestedModel(payload);
    const variant = asNonEmptyString(payload.variant);
    const model = { providerID: session.model?.providerID ?? adapter.id, id: requested?.modelID ?? session.model?.id ?? '' };
    if (requested || variant) await api.model(session.id, { ...model, ...variant && { variant } });
    const selection = { model: { providerID: model.providerID, modelID: model.id }, agent: session.agent ?? adapter.id };
    return {
      result: { sessionId: session.id, directory: session.directory, title: session.title, ...selection, promptDispatched: false, dispatchedAsCommand: false },
      async dispatch(prompt) {
        if (session.time.archived) await adapter.archive.setArchived(session.id, false);
        await syncKnowledge(session.id, session.directory);
        const sender = asNonEmptyString(payload.promptedBySessionId);
        await deliver(session.id, session.directory, { type: 'prompt', prompt: {
          id: asNonEmptyString(payload.messageId) ?? createMessageId(Date.now()), text: prompt, files: [], context: [], agents: [], skills: [],
          ...sender && { metadata: { openchamber: { promptedBy: { sessionID: sender } } } },
        }, source: sender ? 'agent' : 'user' });
        return { ...selection, promptDispatched: true, dispatchedAsCommand: false };
      },
    };
  };
  const native: SessionOperationsBackend = {
    async prepareCreate(payload, options, created) {
      if (payload.goal) throw new OpenChamberControlError('This backend does not support goal mode', 400);
      if (payload.worktree || payload.pullRequest || options.operatorParentId) throw new OpenChamberControlError('This backend does not support worktree creation or child sessions', 400);
      const resolved: ResolvedDirectory = payload.projectId === CHATS_SCOPE_PUBLIC_ID
        ? await directories.validateDirectoryPath(asNonEmptyString(payload.directory))
        : await resolveRequestedDirectory({ ...directories, payload });
      if (!resolved.ok) throw new OpenChamberControlError(resolved.error, resolved.status || 400);
      const title = asNonEmptyString(payload.title);
      const session = await registry.forInput(payload).conversations({ directory: resolved.directory }).create({ ...title && { title } });
      created();
      return prepare(session, payload);
    },
    async prepareExisting(action, id, payload, forked) {
      if (payload.goal) throw new OpenChamberControlError('This backend does not support goal mode', 400);
      const api = registry.forSession(id).conversations({});
      const session = action === 'fork' ? await api.fork(id, asNonEmptyString(payload.messageId) ?? undefined) : await api.get(id);
      if (action === 'fork') forked(session.id, session.directory);
      const prepared = await prepare(session, payload);
      let cursor: string | undefined;
      let baselineAssistantMessageId: string | undefined;
      do {
        const page = await api.messages(session.id, { limit: 100, order: 'desc', cursor });
        baselineAssistantMessageId = page.items.find(item => item.info.role === 'assistant')?.info.id;
        cursor = page.cursor.next;
      } while (!baselineAssistantMessageId && cursor);
      if (baselineAssistantMessageId) prepared.result.baselineAssistantMessageId = baselineAssistantMessageId;
      return prepared;
    },
  };
  const operations = createSessionOperations({
    async forCreate(payload) { await registry.ready; return registry.forInput(payload).id === 'opencode' ? openCode.operationsBackend : native; },
    async forSession(id) { await registry.ready; return registry.forSession(id).id === 'opencode' ? openCode.operationsBackend : native; },
    chatsScope, emitSessionCreatedEvent: openCode.emitSessionCreatedEvent,
  });
  return {
    ...openCode, ...operations,
    queueBackend: (sessionID: string) => registry.forSession(sessionID).id === 'opencode' ? undefined : ({
      isIdle: async () => { const api = registry.forSession(sessionID).conversations({}); await api.get(sessionID); return !(await api.statuses())[sessionID]; },
    }),
  };
}
