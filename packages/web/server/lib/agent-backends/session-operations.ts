import { asNonEmptyString } from '../shared/guards.js';
import { OpenChamberControlError, controlErrorFields } from '../openchamber-control/error.js';
import type { ControlErrorDetails } from '../openchamber-control/error.js';
import { CHATS_SCOPE_PUBLIC_ID, type createChatsScope } from '../scheduled-tasks/chats-scope.js';
import type { CreateOptions, CreateResult, ExistingResult, SessionCreatedEvent, SessionPayload } from '../openchamber-sessions/routes.js';

export interface SessionDispatch {
  model: ExistingResult['model'];
  agent?: string | null | undefined;
  variant?: string | null | undefined;
  promptDispatched: boolean;
  dispatchedAsCommand: boolean;
  promptError?: string;
}

export interface PreparedSessionOperation {
  result: CreateResult & Pick<ExistingResult, 'baselineAssistantMessageId' | 'baselineIdleRecordId'>;
  dispatch(prompt: string): Promise<SessionDispatch>;
  afterSend?(): Promise<void>;
}

export interface SessionOperationsBackend {
  prepareCreate(payload: SessionPayload, options: CreateOptions, created: () => void): Promise<PreparedSessionOperation>;
  prepareExisting(action: 'send' | 'fork', id: string, payload: SessionPayload, forked: (id: string, directory: string) => void): Promise<PreparedSessionOperation>;
}

interface Options {
  forCreate(payload: SessionPayload): Promise<SessionOperationsBackend>;
  forSession(id: string): Promise<SessionOperationsBackend>;
  chatsScope?: ReturnType<typeof createChatsScope> | null;
  emitSessionCreatedEvent?: ((event: SessionCreatedEvent) => void) | undefined;
}

function dispatchedResult<Result extends CreateResult>(result: Result, dispatch: SessionDispatch) {
  return {
    ...result,
    model: dispatch.model,
    promptDispatched: dispatch.promptDispatched,
    dispatchedAsCommand: dispatch.dispatchedAsCommand,
    ...dispatch.agent && { agent: dispatch.agent },
    ...dispatch.variant && { variant: dispatch.variant },
    ...dispatch.promptError && { promptError: dispatch.promptError },
  };
}

export function createSessionOperations({ forCreate, forSession, chatsScope, emitSessionCreatedEvent }: Options) {
  const announce = (result: CreateResult, promptRequested: boolean, sourceSessionID?: string) => {
    try {
      const { sessionId: sessionID, projectId: projectID, directory, title, worktree, model, agent, variant, promptDispatched, dispatchedAsCommand, goalEnabled, goalTokenBudget } = result;
      emitSessionCreatedEvent?.({ sessionID, directory, promptDispatched, dispatchedAsCommand, createdAt: Date.now(),
        ...projectID && { projectID }, ...sourceSessionID && { sourceSessionID }, ...title && { title }, ...worktree && { worktree },
        ...model && promptRequested && { model }, ...agent && promptRequested && { agent }, ...variant && promptRequested && { variant },
        ...goalEnabled && { goalEnabled }, ...goalTokenBudget && { goalTokenBudget },
      });
    } catch { void 0; }
  };
  const create = async (payload: SessionPayload = {}, options: CreateOptions = {}): Promise<CreateResult> => {
    const backend = await forCreate(payload);
    const projectId = asNonEmptyString(payload.projectId) || asNonEmptyString(payload.projectID);
    let input = payload;
    let chatDirectory: string | undefined;
    if (projectId === CHATS_SCOPE_PUBLIC_ID) {
      if (asNonEmptyString(payload.directory)) throw new OpenChamberControlError('Provide only one of projectId or directory', 400);
      if (payload.worktree !== undefined || payload.pullRequest !== undefined) throw new OpenChamberControlError('Chats cannot create a worktree; choose a project', 400);
      if (!chatsScope) throw new OpenChamberControlError('Chats are not available on this server', 503);
      chatDirectory = await chatsScope.createChatDirectory();
      input = { ...payload, projectId: CHATS_SCOPE_PUBLIC_ID, directory: chatDirectory };
    }
    let created = false;
    try {
      const prepared = await backend.prepareCreate(input, options, () => { created = true; });
      const prompt = asNonEmptyString(payload.prompt);
      const result = prompt ? dispatchedResult(prepared.result, await prepared.dispatch(prompt)) : prepared.result;
      announce(result, Boolean(prompt));
      return result;
    } finally {
      if (chatDirectory && !created) await chatsScope?.discardChatDirectory(chatDirectory);
    }
  };
  const run = async (action: 'send' | 'fork', sourceSessionId: string | undefined, payload: SessionPayload | null = {}): Promise<ExistingResult> => {
    const id = asNonEmptyString(sourceSessionId);
    if (payload === null) throw new TypeError("Cannot read properties of null (reading 'prompt')");
    const prompt = asNonEmptyString(payload.prompt);
    if (!id) throw new OpenChamberControlError('sessionId is required', 400);
    if (!prompt) throw new OpenChamberControlError('prompt is required', 400);
    let fork: { sessionId: string; directory: string } | undefined;
    let directory: string | null = null;
    try {
      const backend = await forSession(id);
      const prepared = await backend.prepareExisting(action, id, payload, (sessionId, directory) => { fork = { sessionId, directory }; });
      directory = prepared.result.directory;
      const dispatch = await prepared.dispatch(prompt);
      if (action === 'send' && dispatch.promptDispatched) await prepared.afterSend?.();
      const result: ExistingResult = { ...dispatchedResult(prepared.result, dispatch), action, model: dispatch.model,
        ...action === 'fork' && { sourceSessionId: id },
      };
      if (action === 'fork') announce(result, true, id);
      return result;
    } catch (error) {
      const fields = controlErrorFields(error);
      const details: ControlErrorDetails = {};
      if (fork || fields?.goalConfigured === true) {
        details.partial = true;
        details.partialAction = fork ? 'fork-created' : 'goal-configured';
        details.sessionId = fork?.sessionId ?? id;
        details.directory = fork?.directory ?? directory;
      }
      throw new OpenChamberControlError(error instanceof Error ? error.message : `Failed to ${action} session`, Number(fields?.statusCode) || Number(fields?.status) || 500, details);
    }
  };
  return { create, send: (id: string | undefined, payload: SessionPayload | null | undefined) => run('send', id, payload), fork: (id: string | undefined, payload: SessionPayload | null | undefined) => run('fork', id, payload) };
}
