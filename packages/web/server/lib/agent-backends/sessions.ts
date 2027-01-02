import type { SessionInfo, SessionListInput, SessionMessageInfo } from '@opencode/client';
import type { FilePart, Session, SyntheticMessage, ToolPart } from '@openchamber/sdk/conversations/model';
import type { MessageRecord } from '@openchamber/sdk/conversations/http';
import { projectToolPart, projectUserParts } from '@openchamber/sdk/conversations/opencode';
import { finalAnswerText } from '@openchamber/sdk/conversations/turn-summary';
import type { ControlClient } from '../openchamber-control/opencode-client.js';
import type { FormField } from '../openchamber-control/form-answer.js';
import type { BackendRegistry } from './registry.js';
import { isAgentPrompt } from '../openchamber-control/render-page.js';
import type { ConversationApi } from './conversation-contract.js';
import { openCodeUserMessageID } from './opencode-conversations.js';
import { userContext } from './recent-context.js';
import { z } from 'zod';

type SessionClientFactory = (directory?: string | null) => Promise<ControlClient>;
export interface SessionMessage {
  id: string;
  type: string;
  text?: unknown;
  context?: { type: 'reference' | 'answer'; text: string };
  files?: FilePart[];
  content?: (ToolPart | { type: 'text'; text: string })[];
  finish?: string | undefined;
  error?: unknown;
  model?: {
      providerID?: unknown;
      id?: unknown;
  };
  time: {
      created: number;
      completed?: number;
  };
}
export interface SessionReader {
  finalReplyIDs?: ConversationApi['finalReplyIDs'];
  toolFiles?: ConversationApi['toolFiles'];
  attachment?: ConversationApi['attachment'];
  get(sessionID: string): Promise<SessionInfo>;
  list(input: SessionListInput): ReturnType<ControlClient['session']['list']>;
  active(): Promise<Record<string, {
      type: 'running' | 'busy';
  }>>;
  userMessageID(sessionID: string, number: number): Promise<string | undefined>;
  message(sessionID: string, messageID: string, detailed: boolean): Promise<SessionMessage>;
  messages(sessionID: string, input: {
      limit?: number;
      order?: 'asc' | 'desc';
      cursor?: string;
      detailed?: boolean;
  }): Promise<{
      data: SessionMessage[];
      cursor?: {
          next?: string | null;
      };
  }>;
  rename(sessionID: string, title: string): Promise<void>;
  interrupt(sessionID: string): Promise<{
      interrupted: boolean;
  }>;
  hasPendingInput(sessionID: string): Promise<boolean>;
  forms(sessionID: string): Promise<{
      get: (input: {
          sessionID: string;
          formID: string;
      }) => Promise<{
          fields: readonly FormField[];
      }>;
      reply: ControlClient['session']['form']['reply'];
      cancel: ControlClient['session']['form']['cancel'];
      list: (input: {
          sessionID: string;
      }) => Promise<readonly {
          id: string;
          state?: {
              status?: string;
          };
      }[]>;
  }>;
}

export const sessionInfo = ({ directory, backendID: _backendID, fork, ...info }: Session): SessionInfo => ({
  ...info, location: { directory },
  ...fork?.boundary && { fork: { sessionID: fork.sessionID, boundary: fork.boundary } },
});

function supplemental(text: string, metadata: SyntheticMessage['metadata']): Pick<SessionMessage, 'context'> {
  const type = userContext(metadata);
  return type ? { context: { type, text } } : {};
}

function nativeMessage(info: SessionMessageInfo, sessionID: string, detailed: boolean): SessionMessage {
  if (info.type === 'synthetic') return { id: info.id, type: info.type, time: info.time, ...supplemental(info.text, info.metadata) };
  if (info.type !== 'assistant') return { id: info.id, type: info.type, time: info.time, ...info.type === 'user' && {
    text: info.text,
    ...info.files?.length && { files: projectUserParts(info, { sessionID, messageID: info.id, created: info.time.created }).filter(part => part.type === 'file') },
  } };
  const owner = { sessionID, messageID: info.id };
  const content: NonNullable<SessionMessage['content']> = [];
  for (const item of info.content) {
    if (item.type === 'text') content.push({ type: 'text', text: item === info.content.at(-1) ? finalAnswerText(info, item.text) : item.text });
    else if (detailed && item.type === 'tool') content.push(projectToolPart(item, owner));
    else if (!detailed) content.length = 0;
  }
  return { ...info, content };
}

const openCodeReader = (client: SessionClientFactory): SessionReader => ({
  get: async sessionID => (await client()).session.get({ sessionID }),
  list: async input => (await client(input.directory)).session.list(input),
  active: async () => (await client()).session.active(),
  userMessageID: async (sessionID, number) => openCodeUserMessageID(await client(), sessionID, number),
  message: async (sessionID, messageID, detailed) =>
    nativeMessage(await (await client()).session.message.get({ sessionID, messageID }), sessionID, detailed),
  async messages(sessionID, { detailed, ...input }) {
    const page = await (await client()).message.list({ sessionID, ...input });
    return { ...page, data: page.data.map(info => nativeMessage(info, sessionID, detailed === true)) };
  },
  rename: async (sessionID, title) => { await (await client()).session.update({ sessionID, title }); },
  interrupt: async sessionID => (await client()).session.interrupt({ sessionID }),
  hasPendingInput: async sessionID => (await (await client()).session.inbox.list({ sessionID })).some(item => item.type === 'user' && item.delivery === 'steer' && !isAgentPrompt(item.payload.metadata)),
  forms: async () => (await client()).session.form,
});

function conversationMessage({ info, parts }: MessageRecord, detailed = false): SessionMessage {
  return {
    id: info.id, type: info.role, time: info.time,
    ...info.role === 'synthetic' && supplemental(info.text, info.metadata),
    text: parts.flatMap(part => part.type === 'text' ? [part.text] : []).join(''),
    ...info.role === 'user' && { files: parts.filter(part => part.type === 'file')
      .map(part => ({ ...part, sessionID: info.sessionID, messageID: info.id })) },
    ...info.role === 'assistant' && {
      model: { providerID: info.providerID, id: info.modelID },
      finish: info.finish, error: info.error,
      content: detailed ? parts.filter(part => part.type === 'text' || part.type === 'tool')
        : parts.slice(parts.findLastIndex(part => part.type !== 'text') + 1).filter(part => part.type === 'text'),
    },
  };
}

const conversationReader = (api: ConversationApi): SessionReader => ({
  finalReplyIDs: api.finalReplyIDs,
  toolFiles: api.toolFiles,
  attachment: api.attachment,
  get: async id => sessionInfo(await api.get(id)),
  list: async input => { const page = await api.list(input); return { data: page.sessions.map(sessionInfo), cursor: { next: page.cursor.next ?? null } }; },
  active: async () => Object.fromEntries(Object.entries(await api.statuses()).filter(([, status]) => status.type !== 'idle').map(([id]) => [id, { type: 'busy' as const }])),
  userMessageID: (id, number) => api.userMessageID(id, number),
  message: async (id, messageID, detailed) => conversationMessage(await api.message(id, messageID), detailed),
  async messages(id, { detailed, ...input }) {
    const page = await api.messages(id, { ...input, order: input.order ?? 'asc' });
    return { data: page.items.map(item => conversationMessage(item, detailed)), cursor: { next: page.cursor.next ?? null } };
  },
  rename: (id, title) => api.rename(id, title),
  interrupt: id => api.interrupt(id),
  hasPendingInput: async id => (await api.inbox(id)).some(item => item.info.role === 'user' && item.delivery === 'steer' && !isAgentPrompt(item.info.metadata)),
  forms: async () => ({ ...api.form, reply: async input => { await api.form.reply({ ...input, answer: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).parse(input.answer) }); } }),
});

export function createApplicationSessions(options: { openCode: SessionClientFactory; registry?: BackendRegistry | undefined }) {
  const openCode = openCodeReader(options.openCode);
  const forSession = async (sessionID: string): Promise<SessionReader> => {
    await options.registry?.ready;
    return options.registry ? conversationReader(options.registry.forSession(sessionID).conversations({})) : openCode;
  };
  return {
    get: async (id: string) => (await forSession(id)).get(id),
    async fork(id: string, before?: string) {
      await options.registry?.ready;
      return options.registry
        ? sessionInfo(await options.registry.forSession(id).conversations({}).fork(id, before))
        : (await options.openCode()).session.fork({ sessionID: id, before });
    },
    async list(input: SessionListInput) {
      await options.registry?.ready;
      if (!options.registry) return openCode.list(input);
      const page = await options.registry.list(input);
      return { data: page.sessions.map(sessionInfo), cursor: { next: page.cursor.next ?? null } };
    },
    async active(sessionID?: string) {
      await options.registry?.ready;
      if (!options.registry) return openCode.active();
      if (sessionID && options.registry.forSession(sessionID).id !== 'opencode') return (await forSession(sessionID)).active();
      const adapters = [options.registry.forSession(), ...options.registry.additional];
      return Object.assign({}, ...await Promise.all(adapters.map(adapter => conversationReader(adapter.conversations({})).active())));
    },
    forSession,
    messages: async (id: string, input: Parameters<SessionReader['messages']>[1]) => (await forSession(id)).messages(id, input),
    rename: async (id: string, title: string) => (await forSession(id)).rename(id, title),
    interrupt: async (id: string) => (await forSession(id)).interrupt(id),
    hasPendingInput: async (id: string) => (await forSession(id)).hasPendingInput(id),
    forms: async (id: string, client = options.openCode) => options.registry ? (await forSession(id)).forms(id) : openCodeReader(client).forms(id),
  };
}
export type ApplicationSessions = ReturnType<typeof createApplicationSessions>;
