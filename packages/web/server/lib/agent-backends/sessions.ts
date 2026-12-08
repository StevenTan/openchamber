import type { SessionInfo, SessionListInput } from '@opencode/client';
import type { Session } from '@openchamber/sdk/conversations/model';
import type { ControlClient } from '../openchamber-control/opencode-client.js';
import type { FormField } from '../openchamber-control/form-answer.js';
import type { BackendRegistry } from './registry.js';
import { isAgentPrompt } from '../openchamber-control/render-page.js';
import type { ConversationApi } from './conversation-contract.js';
import { z } from 'zod';

type SessionClientFactory = (directory?: string | null) => Promise<ControlClient>;
interface SessionMessage {
  id: string;
  type: string;
  text?: unknown;
  content?: {
      type: string;
      text?: unknown;
  }[];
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
  messages(sessionID: string, input: {
      limit?: number;
      order?: 'asc' | 'desc';
      cursor?: string;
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

const openCodeReader = (client: SessionClientFactory): SessionReader => ({
  get: async sessionID => (await client()).session.get({ sessionID }),
  list: async input => (await client(input.directory)).session.list(input),
  active: async () => (await client()).session.active(),
  messages: async (sessionID, input) => (await client()).message.list({ sessionID, ...input }),
  rename: async (sessionID, title) => { await (await client()).session.update({ sessionID, title }); },
  interrupt: async sessionID => (await client()).session.interrupt({ sessionID }),
  hasPendingInput: async sessionID => (await (await client()).session.inbox.list({ sessionID })).some(item => item.type === 'user' && item.delivery === 'steer' && !isAgentPrompt(item.payload.metadata)),
  forms: async () => (await client()).session.form,
});

const conversationReader = (api: ConversationApi): SessionReader => ({
  get: async id => sessionInfo(await api.get(id)),
  list: async input => { const page = await api.list(input); return { data: page.sessions.map(sessionInfo), cursor: { next: page.cursor.next ?? null } }; },
  active: async () => Object.fromEntries(Object.entries(await api.statuses()).filter(([, status]) => status.type !== 'idle').map(([id]) => [id, { type: 'busy' as const }])),
  async messages(id, input) {
    const page = await api.messages(id, { ...input, order: input.order ?? 'asc' });
    return { data: page.items.map(({ info, parts }) => ({ id: info.id, type: info.role,
      text: parts.flatMap(part => part.type === 'text' ? [part.text] : []).join(''), time: info.time,
      ...info.role === 'assistant' && { model: { providerID: info.providerID, id: info.modelID }, content: parts.flatMap(part => part.type === 'text' ? [{ type: 'text', text: part.text }] : []) },
    })), cursor: { next: page.cursor.next ?? null } };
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
    messages: async (id: string, input: Parameters<SessionReader['messages']>[1]) => (await forSession(id)).messages(id, input),
    rename: async (id: string, title: string) => (await forSession(id)).rename(id, title),
    interrupt: async (id: string) => (await forSession(id)).interrupt(id),
    hasPendingInput: async (id: string) => (await forSession(id)).hasPendingInput(id),
    forms: async (id: string, client = options.openCode) => options.registry ? (await forSession(id)).forms(id) : openCodeReader(client).forms(id),
  };
}
export type ApplicationSessions = ReturnType<typeof createApplicationSessions>;
