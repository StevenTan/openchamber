import { z } from 'zod';
import { projectOpenCodeCheckpoint } from '@openchamber/sdk/conversations/opencode';
import { projectSession, projectMessages, projectInboxMessage, projectAgent, mergeConfigDocuments, configModelIdentifier } from '@openchamber/sdk/conversations/opencode';
import { compact } from '@openchamber/sdk/conversations/identities';
import type { ConversationApi, ConversationContextOptions } from './conversation-contract.js';
import { shellMessageRecords } from '../opencode/message-shells.js';
import { HISTORICAL_FORK_CACHE_NOTICE } from './conversation-storage.js';
import { hasTag } from '../openchamber-sessions/contracts.js';
import type { ConversationRuntime } from './conversation-runtime.js';
import { createOpenCodeInput } from './opencode-input.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import type { MessageListOptions, MessagePage } from '@openchamber/sdk/conversations/http';
import type { OpenCodeClient } from '@opencode/client';

const cursor = (value: { previous?: string | null | undefined; next?: string | null | undefined }) => ({ ...value.previous != null && { previous: value.previous }, ...value.next != null && { next: value.next } });
const spacesSchema = z.object({ spaces: z.array(z.object({ id: z.string(), name: z.string(), taskTitle: z.object({ title: z.string(), by: z.enum(['user', 'agent']) }).nullish(), state: z.enum(['complete', 'partial', 'stale', 'unknown']), projectDirectory: z.string().nullable(), directory: z.string().nullable() })).optional() });

export async function openCodeUserMessageID(client: Pick<OpenCodeClient, 'message'>, sessionID: string, number: number) {
  let next: string | undefined;
  do {
    const page = await client.message.list({
      sessionID, type: 'user', limit: Math.min(number, 200), ...next ? { cursor: next } : { order: 'asc' },
    });
    const target = page.data[number - 1];
    if (target) return target.id;
    number -= page.data.length;
    next = page.cursor?.next ?? undefined;
    if (!page.data.length) break;
  } while (next);
}

export function createOpenCodeConversations({ client, directory }: ConversationContextOptions & { client: OpenCodeClient }, history: ConversationRuntime): ConversationApi {
  const messages = async (id: string, input: MessageListOptions): Promise<MessagePage> => {
    const limit = input.limit ?? 100;
    const native = async (order: 'asc' | 'desc', after?: string, size = limit) => {
      const page = await client.message.list({ sessionID: id, limit: size, cursor: after, order: after ? undefined : order });
      const items = history.mergeMessages(projectMessages(page.data, id).map(item => ({ info: item.message, parts: item.parts })), false);
      return { items: input.partShells ? shellMessageRecords(items) : items, cursor: cursor(page.cursor) };
    };
    if (!history.hasImportedHistory(id)) return native(input.order ?? 'desc', input.cursor);
    const anchor = input.cursor && !input.cursor.includes(':')
      ? z.object({ id: z.string(), order: z.enum(['asc', 'desc']) }).parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString()))
      : undefined;
    const [side, direction, token] = input.cursor?.split(':', 3) ?? [];
    const order = anchor?.order ?? (direction === 'asc' || (!input.cursor && input.order === 'asc') ? 'asc' : 'desc');
    const local = anchor ? history.isImported(id, anchor.id) : side ? side === 'history' : order === 'asc';
    const after = anchor ? input.cursor : token ? decodeURIComponent(token) : undefined;
    const read = async (prefix: boolean, size: number, start?: string) => prefix
      ? history.messages(id, { ...input, limit: size, order, cursor: start }, true)
      : native(order, start, size);
    const next = (prefix: boolean, value?: string) => (prefix ? 'history:' : 'native:') + order + (value ? ':' + encodeURIComponent(value) : '');
    const page = await read(local, limit, after);
    if (page.cursor.next) return { items: page.items, cursor: { next: next(local, page.cursor.next) } };
    if (local !== (order === 'asc')) return { items: page.items, cursor: {} };
    if (page.items.length === limit) return { items: page.items, cursor: { next: next(!local) } };
    const rest = await read(!local, limit - page.items.length);
    return { items: [...page.items, ...rest.items], cursor: rest.cursor.next ? { next: next(!local, rest.cursor.next) } : {} };
  };
  return {
    create: async input => projectSession(await client.session.create({ permissions: input.permissions, id: input.id, title: input.title, agent: input.agent, model: input.model ? { id: input.model.id, providerID: input.model.providerID, ...input.model.variant != null && { variant: input.model.variant } } : undefined, metadata: input.metadata, location: directory ? { directory } : undefined })),
    async list(input) {
      const page = await client.session.list({ directory: input.global ? undefined : directory, limit: input.limit ?? 100, order: input.order, search: input.search, cursor: input.cursor, parentID: input.parentID });
      return { sessions: page.data.map(projectSession), cursor: cursor(page.cursor), ...spacesSchema.parse(page) };
    },
    get: async (id, options) => projectSession(await client.session.get({ sessionID: id }, options)),
    async remove(id) {
      try { await client.session.remove({ sessionID: id }); }
      catch (error) {
        if (!history.copyingFork(id) || !hasTag(error) || error._tag !== 'SessionNotFoundError') throw error;
      }
      history.remove(id);
    },
    rename: async (id, title) => { await client.session.update({ sessionID: id, title }); },
    view: async (id, idle) => { await client.session.view({ sessionID: id, idle }); },
    async userMessageID(id, number) {
      const imported = history.importedUsers(id);
      return number <= imported ? history.importedUserID(id, number) : openCodeUserMessageID(client, id, number - imported);
    },
    toolFiles: history.toolFiles,
    attachment: history.attachment,
    messages,
    async checkpoint(id, messageID) {
      if (history.isImported(id, messageID)) return history.transferCheckpoint(id, messageID);
      return projectOpenCodeCheckpoint(await client.session.message.get({ sessionID: id, messageID }));
    },
    async message(id, messageID) {
      const imported = history.importedMessage(id, messageID);
      if (imported) return imported;
      const native = await client.session.message.get({ sessionID: id, messageID });
      const message = history.mergeMessages(projectMessages([native], id).map(item => ({ info: item.message, parts: item.parts })))[0];
      if (!message) throw new OpenChamberControlError('Message not found', 404);
      return message;
    },
    inbox: async id => (await client.session.inbox.list({ sessionID: id })).flatMap(item => {
      const message = projectInboxMessage(item, { sessionID: id, messageID: item.id, created: item.time.created });
      return message ? [{ ...message, delivery: item.delivery }] : [];
    }),
    cancelInbox: async (id, messageID) => { await client.session.inbox.cancel({ sessionID: id, inboxID: messageID }); },
    model: async (id, model) => { await client.session.switchModel({ sessionID: id, model: { id: model.id, providerID: model.providerID, ...model.variant != null && { variant: model.variant } } }); },
    agent: async (id, agent) => { await client.session.switchAgent({ sessionID: id, agent }); },
    ...createOpenCodeInput(client, history, directory),
    interrupt: id => client.session.interrupt({ sessionID: id }),
    compact: async id => { await client.session.compact({ sessionID: id }); },
    async catalog(_sessionID, includeProviders = true, types) {
      const [models, fallback, providers] = await Promise.all([client.model.list({ types }), client.model.default().catch(() => undefined), includeProviders ? client.provider.list().then(result => result.data) : []]);
      return { providers, models: models.data.map(model => ({ ...model, variants: model.variants ?? [] })), ...fallback?.data && { default: { id: fallback.data.modelID, providerID: fallback.data.providerID } } };
    },
    providers: async () => (await client.provider.list()).data,
    agents: async () => (await client.agent.list()).data.map(projectAgent),
    pendingForms: async () => (await client.form.list()).data,
    pendingPermissions: async () => (await client.permission.request.list()).data,
    replyPermission: async (sessionID, requestID, decision, message) => { await client.permission.reply({ sessionID, requestID, decision, message }); },
    async configuration() {
      const config = mergeConfigDocuments(await client.config.get());
      return compact({ defaultAgent: config.default_agent, defaultModel: configModelIdentifier(config.model) });
    },
    async statuses() {
      const active = z.record(z.string().min(1), z.object({ type: z.literal('running') })).parse(await client.session.active());
      return history.replaceStatuses('opencode', Object.fromEntries(Object.keys(active).map(id => [id, { type: 'busy' as const }])));
    },
    stageRevert: (id, messageID) => client.session.revert.stage({ sessionID: id, messageID }),
    clearRevert: async id => { await client.session.revert.clear({ sessionID: id }); },
    commitRevert: async id => { await client.session.revert.commit({ sessionID: id }); },
    async fork(id, before, _metadata, register) {
      const child = projectSession(await client.session.fork({ sessionID: id, before }));
      register?.(child);
      if (before) history.stageContext(child.id, { origin: 'host', text: HISTORICAL_FORK_CACHE_NOTICE, description: 'Fork cache', resume: false });
      else history.copyMemory(id, child.id);
      const messages = async (sessionID: string, after?: string) => {
        const page = await client.message.list({ sessionID, limit: 100, order: after ? undefined : 'asc', cursor: after });
        return { items: projectMessages(page.data, sessionID).map(item => ({ info: item.message, parts: item.parts })), cursor: cursor(page.cursor) };
      };
      await history.fork(id, child.id, after => messages(child.id, after), after => messages(id, after));
      return child;
    },
    form: {
      get: (input, options) => client.session.form.get(input, options),
      create: async (input, options) => { await client.session.form.create(input, options); },
      reply: async (input, options) => { await client.session.form.reply(input, options); },
      cancel: async (input, options) => { await client.session.form.cancel(input, options); },
      list: input => client.session.form.list(input),
    },
  };
}
