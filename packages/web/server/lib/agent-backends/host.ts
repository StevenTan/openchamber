import { createAgentCollaboration } from './collaboration.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { isString } from '../shared/guards.js';
import type { Server } from 'node:http';
import { createAntigravityBackend } from './antigravity.js';
import { createAntigravitySearchSource } from './antigravity-search.js';
import { createBackendMcpIdentity } from './mcp-identity.js';
import { resolveOpenCodeMcpContext } from '../opencode/mcp-context.js';
import { createManagedAgentTools } from '../opencode/managed-agent-tools.js';
import type { AcpConversationEvent } from '@openchamber/sdk/agent-backends';
import { createQuestionRuntime, createConversationQuestionSession } from '../agent-question/src/runtime.js';
import type { OpenCodeSessionArchive } from '../openchamber-sessions/session-archive.js';
import { configureAntigravityQuotaReader } from '../quota/providers/antigravity/index.js';
import { createTurnDiffRuntime } from '../turn-diffs/runtime.js';
import { createToolActivity } from '../agent-tool/activity.js';
import type { createManagedSessionKnowledgeRuntime } from '../session-knowledge/managed-runtime.js';
import { createBackendRegistry } from './registry.js';
import { createOpenCodeAdapter } from './opencode-adapter.js';
import { openCodeCheckpoint } from './opencode-checkpoint.js';
import { openCodeSummaryBlock } from '@openchamber/sdk/conversations/opencode';
import { checkpointUsage } from './recent-context.js';
import { createAntigravityAdapter } from './antigravity-adapter.js';
import type { BackendID } from './contracts.js';
import express from 'express';
import type { OpenCodeClient } from '@opencode/client';
import type { Application } from '../shared/http-contracts.js';
import { registerAgentBackendRoutes } from './routes.js';
import { registerConversationRoutes } from './conversation-routes.js';
import { createConversationStream, type ConversationEventHub } from './conversation-stream.js';
import { antigravityEvents } from './antigravity-events.js';
import type { ForwardEventPayload } from '../event-stream/contracts.js';
import { listConversationSkills, conversationSkillGuidance, registerSkillCatalogRoute } from './skills.js';
import { readProjectRules } from './project-rules.js';
import { createConversationStorage } from './conversation-storage.js';
import { createConversationRuntime } from './conversation-runtime.js';
import { createConversationTransfer } from './conversation-transfer.js';
import { createConversationCatalog } from './conversation-catalog.js';
import { createConversationInput } from './conversation-input.js';
import type { createMessageQueueRuntime } from '../message-queue/runtime.js';
import type { SyncEvent } from '@openchamber/sdk/conversations/events';
import { registerMarkdownImageGrantRoutes } from '../markdown-image-grants/routes.js';

interface Options {
  dataDir: string;
  server(): Server | null;
  tools(): ReturnType<typeof createManagedAgentTools>;
  environment(): NodeJS.ProcessEnv;
  publish(event: { type: 'openchamber:acp'; properties: AcpConversationEvent }): void;
  hub: ConversationEventHub;
  openCodeClient(directory?: string, requestFetch?: typeof fetch): OpenCodeClient;
  initializeSession(sessionID: string, directory: string, source?: { id: string; directory: string }): Promise<void>;
  readInstructions(sessionID: string): Promise<Array<{ key: string; text: string }>>;
  onUserInput(sessionID: string, directory: string): void;
  processForwardedEventPayload?: ForwardEventPayload;
  managedSkills?(): { skillDirectories(): readonly string[]; opencodeSkillFile(): string | undefined; opencodeSkillDefaults(): string | undefined } | null;
  readSubagentMaxDepth?(): Promise<number | undefined>;
  queue: ReturnType<typeof createMessageQueueRuntime>;
  onSessionEvent?(event: SyncEvent): void;
  inheritForkFolder?(sourceID: string, sessionID: string): Promise<void>;
}
export function createAgentBackendHost(options: Options) {
  const storage = createConversationStorage(options.dataDir);
  const onUserInput = (id: string, directory: string) => { collaboration.userInput(id); options.onUserInput(id, directory); };
  const history = createConversationRuntime(storage, (events, directory) => stream.publish(events, directory), (id, status) => options.queue.sessionStatus(id, status.type === 'idle' ? 'idle' : 'busy'), onUserInput, (event, owner) => collaboration.observe(event, owner));
  const stream = createConversationStream(options.hub, options.processForwardedEventPayload, event => {
    const recorded = storage.catalog.record(event);
    history.record(recorded);
  }, (event, phase) => {
    if (!storage.catalog.visible(event)) return;
    const visible = catalog.project(event, phase);
    return visible && history.project(storage.catalog.project(visible));
  });
  const unsubscribeHistory = options.hub.subscribeStatus(status => {
    if (status.type === 'connect') void catalog.refresh().catch(error => console.warn('[conversations] OpenCode catalog synchronization failed:', error)).finally(() => stream.refresh());
    else catalog.invalidate();
  });
  const identity = createBackendMcpIdentity();
  const owners = new Map<string, BackendID>(storage.catalog.owners());
  const turnDiffs = createTurnDiffRuntime(options.dataDir, storage, id => history.statuses()[id] !== undefined);
  const skillDirectories = () => options.managedSkills?.()?.skillDirectories() ?? [];
  const openCodeSkills = (directory: string) => {
    const managed = options.managedSkills?.();
    return listConversationSkills(directory, managed?.skillDirectories(), { defaultDirectory: managed?.opencodeSkillDefaults() });
  };
  const backend = createAntigravityBackend({
    ...options,
    onUserInput,
    storage,
    runtime: history,
    recentStores: sessionID => options.tools().recentStores(sessionID),
    readInstructions: async sessionID => {
      const session = await backend.get(sessionID);
      const skills = await listConversationSkills(session.directory, skillDirectories(), { excludedFile: options.managedSkills?.()?.opencodeSkillFile() });
      return [...await options.readInstructions(sessionID), ...await readProjectRules(session.directory), { key: 'skills', text: conversationSkillGuidance(skills), skills: skills.filter(skill => skill.enabled && skill.autoinvoke) }];
    },
    turnDiffs,
    registerSession: (sessionID, previousID) => { if (previousID) owners.delete(previousID); owners.set(sessionID, 'antigravity'); },
    unregisterSession: sessionID => { owners.delete(sessionID); },
    publish: event => {
      if (event.type === 'control') { options.publish({ type: 'openchamber:acp', properties: event }); return; }
      if (event.type === 'turn' || event.type === 'update') return;
      const events: SyncEvent[] = event.type === 'deleted'
        ? [{ type: 'session.deleted', properties: { sessionID: event.sessionID } }]
        : antigravityEvents(event).map(storage.catalog.record).filter(storage.catalog.visible);
      stream.publish(events, event.type === 'deleted' ? event.directory : event.session.directory);
      for (const item of events) options.onSessionEvent?.(item);
    },
    publishForm: (type, data, directory) => options.hub.injectEvent({ directory, spaceId: null, payload: { id: randomUUID(), created: Date.now(), type, data: z.record(z.string(), z.json()).parse(data), location: { directory } } }),
    configureMcp: configDirectory => {
      const address = options.server()?.address();
      if (!address || isString(address)) throw new Error('OpenChamber listener is unavailable');
      return identity.configure(configDirectory, address.port);
    },
  });
  configureAntigravityQuotaReader(() => backend.quota());
  const activity = createToolActivity({
    allocateOutput: storage.outputs.allocate,
    changed: async (sessionID, call) => { history.tool(sessionID, call, storage.catalog.get(sessionID)?.directory ?? ''); },
  });
  let conversationFetch: typeof fetch | undefined;
  const catalog = createConversationCatalog(storage.catalog, { opencode: createOpenCodeAdapter(history, (directory, requestFetch) => options.openCodeClient(directory, requestFetch ?? conversationFetch)), antigravity: createAntigravityAdapter(backend) }, stream.publish, options.inheritForkFolder);
  const registry = createBackendRegistry(catalog.adapters, owners, backend.ready, catalog.list);
  const input = createConversationInput({ queue: options.queue, runtime: history, api: (sessionID, directory) => registry.forSession(sessionID).conversations({ directory, fetch: conversationFetch }), publish: stream.publish });
  const collaboration: ReturnType<typeof createAgentCollaboration> = createAgentCollaboration({
    storage, input, initialize: options.initializeSession, readSubagentMaxDepth: options.readSubagentMaxDepth,
    api: (id, directory) => registry.forSession(id).conversations({ directory, fetch: conversationFetch }),
    abortTools: id => options.tools().abortSession(id),
    activeModel: id => {
      const messageID = history.owner(id)?.messageID;
      const info = messageID ? storage.messageInfo(id, messageID) : undefined;
      return info?.role === 'assistant' && info.providerID && info.modelID ? { providerID: info.providerID, id: info.modelID, ...info.variant && { variant: info.variant } } : undefined;
    },
    nativeParent: async (sessionID, directory) => (await options.openCodeClient(directory, conversationFetch).session.get({ sessionID })).parentID,
  });
  const applicationDirectory = (sessionID: string) => backend.lookup(sessionID)?.directory;
  const toolOptions = {
    collaborate: collaboration.collaborate,
    turnDiffs,
    applicationContext: (request: Parameters<typeof resolveOpenCodeMcpContext>[0]) => {
      const context = identity.resolve(request, backend.mcpSession) ?? resolveOpenCodeMcpContext(request);
      const owner = { messageID: z.string().parse(context.messageID ?? history.owner(context.sessionID)?.messageID), turnID: context.turnID ?? turnDiffs.current(context.sessionID)?.turnID ?? history.owner(context.sessionID)?.turnID, partID: context.partID };
      return { ...context, ...owner, record: activity.record(context.sessionID, context.callID, owner, request),
        patchDrafts: storage.patchDrafts };
    },
    applicationDirectory,
    authorizeMcpRequest: (request: { headers: Record<string, string | string[] | undefined> }) => identity.authorize(request.headers),
  };
  const applicationPolicy = (sessionID: string) => {
    const directory = applicationDirectory(sessionID);
    return directory ? { directory, projectDirectory: directory, rules: [] } : undefined;
  };
  const transfer = createConversationTransfer({
    registry, storage, history,
    inheritFolder: async (from, to) => options.inheritForkFolder?.(from, to),
    summarize: async (source, prompt) => source.backendID === 'antigravity'
      ? backend.summarizeTransfer(source.id, prompt)
      : (await options.openCodeClient(source.directory, conversationFetch).session.generate({ sessionID: source.id, prompt })).text,
  });
  const conversations = { registry, transfer, abortTools: (id: string) => options.tools().abortSession(id), permissions: { list: (directory?: string) => options.tools().permissions.list(directory) }, input };
  return {
    backend, registry, stream, input,
    antigravitySearch: createAntigravitySearchSource(storage, backend),
    async directoryReferences(backendID?: BackendID) { await backend.ready; return storage.catalog.directoryReferences(backendID); },
    registerToolRoutes(app: Application) {
      options.tools().registerRoutes(app, express);
      registerSkillCatalogRoute(app, express, { authorize: req => options.tools().authorizeRequest(req), listSkills: openCodeSkills });
      app.post('/api/openchamber/agent-tool/compaction-summary', express.json({ limit: '1mb' }), async (req, res) => {
        if (!options.tools().authorizeRequest(req)) return res.status(401).json({ error: 'Unauthorized' });
        const { sessionID, summary } = z.object({ sessionID: z.string().min(1), summary: z.string() }).parse(req.body);
        const checked = storage.outputs.checkSummary(sessionID, summary);
        return res.json({ summary: checked, counts: checkpointUsage(openCodeSummaryBlock(checked), checked, '', []) });
      });
      app.post('/api/openchamber/agent-tool/compaction-history', express.json({ limit: '16kb' }), async (req, res) => {
        if (!options.tools().authorizeRequest(req)) return res.status(401).json({ error: 'Unauthorized' });
        const input = z.object({ sessionID: z.string().min(1), through: z.string().min(1), userCount: z.number().int().nonnegative() }).parse(req.body);
        const api = catalog.adapters.opencode.conversations({ fetch: conversationFetch });
        const stores = await options.tools().recentStores(input.sessionID);
        const checkpoint = await openCodeCheckpoint(api, storage.outputs, input.sessionID, input.through, input.userCount + storage.importedUsers(input.sessionID), stores);
        const prompt = await readFile(new URL('./antigravity-compaction-prompt.txt', import.meta.url), 'utf8');
        return res.json({ ...checkpoint, prompt: prompt.trim() });
      });
    },
    registerRoutes(app: Application, imageGrants: Omit<Parameters<typeof registerMarkdownImageGrantRoutes>[1], 'backendRegistry'>) {
      stream.registerRoutes(app);
      registerAgentBackendRoutes(app, express, backend);
      registerConversationRoutes(app, express, { ...conversations, phase: 'native', listSkills: directory => listConversationSkills(directory, skillDirectories()) });
      registerMarkdownImageGrantRoutes(app, { ...imageGrants, backendRegistry: registry });
    },
    registerConversations(app: Application, requestFetch: typeof fetch) {
      conversationFetch = requestFetch;
      registerConversationRoutes(app, express, { ...conversations, phase: 'opencode', fetch: requestFetch, listSkills: openCodeSkills });
    },
    archive: {
      setArchived: async (sessionID: string, archived: boolean) => { await registry.ready; return registry.forSession(sessionID).archive.setArchived(sessionID, archived); },
      readArchivedAt: async (sessionID: string, readOptions?: Parameters<OpenCodeSessionArchive['readArchivedAt']>[1]) => { await registry.ready; return registry.forSession(sessionID).archive.readArchivedAt(sessionID, readOptions); },
    },
    close: async () => { await backend.close(); await turnDiffs.close(); stream.close(); unsubscribeHistory(); history.close(); },
    toolOptions,
    applicationPolicy,
    createTools(toolInput: ToolOptions): AgentBackendTools {
      const questionRuntime = createQuestionRuntime({
        dataDir: toolInput.questionDataDir, globalEventHub: options.hub,
        isSessionArchived: toolInput.isSessionArchived, isEnabled: toolInput.isEnabled,
        client: async sessionID => {
          await registry.ready;
          return { session: createConversationQuestionSession(registry.forSession(sessionID).conversations({})) };
        },
        deliver: async ({ sessionID, ...context }, requestOptions) => { await input.deliver(sessionID, undefined, { type: 'context', context: { ...context, origin: 'tool-response' } }, requestOptions); },
      });
      const agentToolRuntime = createManagedAgentTools({
        sessionMemory: storage.memory,
        instanceDir: toolInput.instanceDir, control: toolInput.control, client: toolInput.client,
        server: options.server, getCommandEnvironment: options.environment,
        ...toolOptions, questionRuntime,
        permissionOptions: { ...toolInput.permissionOptions, applicationPolicy },
      });
      return { questionRuntime, agentToolRuntime };
    },
  };
}

export function createManagedAgentBackendHost(options: Omit<Options, 'initializeSession' | 'readInstructions'> & {
  initializePermission(sessionID: string, source?: { id: string; directory: string }): Promise<void>;
  syncKnowledge: ReturnType<typeof createManagedSessionKnowledgeRuntime>['sync'];
  readInstructions(sessionID: string): Promise<Array<{ key: string; text: string }>>;
}) {
  const host = createAgentBackendHost({
    ...options,
    publish: event => {
      if (event.properties.type === 'control') options.publish(event);
    },
    initializeSession: async (sessionID, directory, source) => {
      await options.initializePermission(sessionID, source);
      await options.syncKnowledge(sessionID, directory);
    },
    readInstructions: async sessionID => {
      await options.syncKnowledge(sessionID, (await host.backend.get(sessionID)).directory);
      return options.readInstructions(sessionID);
    },
  });
  options.queue.start();
  return host;
}

type ToolOptions = Pick<Parameters<typeof createManagedAgentTools>[0], 'instanceDir' | 'control' | 'client' | 'permissionOptions'>
  & Pick<Parameters<typeof createQuestionRuntime>[0], 'isSessionArchived' | 'isEnabled'>
  & { questionDataDir: string };

interface AgentBackendTools {
  questionRuntime: ReturnType<typeof createQuestionRuntime>;
  agentToolRuntime: ReturnType<typeof createManagedAgentTools>;
}
