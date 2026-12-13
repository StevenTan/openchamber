import type { SessionInfo, SessionListInput, SessionMessageInfo } from '@opencode/client';
import type { Session, ToolPart } from '@openchamber/sdk/conversations/model';
import type { MessageRecord } from '@openchamber/sdk/conversations/http';
import { projectToolPart } from '@openchamber/sdk/conversations/opencode';
import type { ControlClient } from '../openchamber-control/opencode-client.js';
import type { FormField } from '../openchamber-control/form-answer.js';
import type { BackendRegistry } from './registry.js';
import { isAgentPrompt } from '../openchamber-control/render-page.js';
import type { ConversationApi } from './conversation-contract.js';
import { z } from 'zod';

type SessionClientFactory = (directory?: string | null) => Promise<ControlClient>;
export interface SessionMessage {
  id: string;
  type: string;
  text?: unknown;
  content?: {
      type: string;
      text?: unknown;
  }[];
  tools?: ToolPart[];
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
  get(sessionID: string): Promise<SessionInfo>;
  list(input: SessionListInput): ReturnType<ControlClient['session']['list']>;
  active(): Promise<Record<string, {
      type: 'running' | 'busy';
  }>>;
  message(sessionID: string, messageID: string, includeOutputs: boolean): Promise<SessionMessage>;
  messages(sessionID: string, input: {
      limit?: number;
      order?: 'asc' | 'desc';
      cursor?: string;
      includeOutputs?: boolean;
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

function nativeMessage(info: SessionMessageInfo, sessionID: string, includeOutputs: boolean): SessionMessage {
  if (!includeOutputs || info.type !== 'assistant') return info;
  const owner = { sessionID, messageID: info.id };
  return { ...info, tools: info.content.flatMap(item => item.type === 'tool' ? [projectToolPart(item, owner)] : []) };
}

const openCodeReader = (client: SessionClientFactory): SessionReader => ({
  get: async sessionID => (await client()).session.get({ sessionID }),
  list: async input => (await client(input.directory)).session.list(input),
  active: async () => (await client()).session.active(),
  message: async (sessionID, messageID, includeOutputs) =>
    nativeMessage(await (await client()).session.message.get({ sessionID, messageID }), sessionID, includeOutputs),
  async messages(sessionID, { includeOutputs, ...input }) {
    const page = await (await client()).message.list({ sessionID, ...input });
    return includeOutputs ? { ...page, data: page.data.map(info => nativeMessage(info, sessionID, true)) } : page;
  },
  rename: async (sessionID, title) => { await (await client()).session.update({ sessionID, title }); },
  interrupt: async sessionID => (await client()).session.interrupt({ sessionID }),
  hasPendingInput: async sessionID => (await (await client()).session.inbox.list({ sessionID })).some(item => item.type === 'user' && item.delivery === 'steer' && !isAgentPrompt(item.payload.metadata)),
  forms: async () => (await client()).session.form,
});

function conversationMessage({ info, parts }: MessageRecord, includeOutputs = false): SessionMessage {
  return {
    id: info.id, type: info.role, time: info.time,
    text: parts.flatMap(part => part.type === 'text' ? [part.text] : []).join(''),
    ...info.role === 'assistant' && {
      model: { providerID: info.providerID, id: info.modelID },
      content: parts.filter(part => part.type === 'text'),
      ...includeOutputs && { tools: parts.filter(part => part.type === 'tool') },
    },
  };
}

const conversationReader = (api: ConversationApi): SessionReader => ({
  get: async id => sessionInfo(await api.get(id)),
  list: async input => { const page = await api.list(input); return { data: page.sessions.map(sessionInfo), cursor: { next: page.cursor.next ?? null } }; },
  active: async () => Object.fromEntries(Object.entries(await api.statuses()).filter(([, status]) => status.type !== 'idle').map(([id]) => [id, { type: 'busy' as const }])),
  message: async (id, messageID, includeOutputs) => conversationMessage(await api.message(id, messageID), includeOutputs),
  async messages(id, { includeOutputs, ...input }) {
    const page = await api.messages(id, { ...input, order: input.order ?? 'asc' });
    return { data: page.items.map(item => conversationMessage(item, includeOutputs)), cursor: { next: page.cursor.next ?? null } };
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
    message: async (id: string, messageID: string, includeOutputs: boolean) => (await forSession(id)).message(id, messageID, includeOutputs),
    messages: async (id: string, input: Parameters<SessionReader['messages']>[1]) => (await forSession(id)).messages(id, input),
    rename: async (id: string, title: string) => (await forSession(id)).rename(id, title),
    interrupt: async (id: string) => (await forSession(id)).interrupt(id),
    hasPendingInput: async (id: string) => (await forSession(id)).hasPendingInput(id),
    forms: async (id: string, client = options.openCode) => options.registry ? (await forSession(id)).forms(id) : openCodeReader(client).forms(id),
  };
}
export type ApplicationSessions = ReturnType<typeof createApplicationSessions>;
