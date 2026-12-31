import type { Agent, Provider } from '@openchamber/sdk/conversations/catalog';
import type { Session, ModelSelection, SessionStatus } from '@openchamber/sdk/conversations/model';
import type { CheckpointDetails, CreateConversation, MessageListOptions, MessagePage, MessageRecord, ProviderCatalog, SessionListOptions, SessionPage } from '@openchamber/sdk/conversations/http';
import type { FormField, FormRequest, FormValue, PermissionRequest } from '@openchamber/sdk/conversations/requests';
import type { ConversationConfiguration } from '@openchamber/sdk/conversations/http';
import type { ConversationDeliveryApi } from './conversation-delivery.js';
import type { ConversationStorage } from './conversation-storage.js';

export interface ConversationContextOptions {
  directory?: string | undefined;
  fetch?: typeof fetch | undefined;
}

export interface ConversationForms {
  get(input: { sessionID: string; formID: string }, options?: { signal?: AbortSignal }): Promise<{ fields: readonly FormField[]; state: { status: string; answer?: Record<string, FormValue> } }>;
  create(input: Omit<FormRequest, 'id'> & { id?: string }, options?: { signal?: AbortSignal }): Promise<void>;
  reply(input: { sessionID: string; formID: string; answer: Record<string, FormValue> }, options?: { signal?: AbortSignal }): Promise<void>;
  cancel(input: { sessionID: string; formID: string; message?: string | undefined }, options?: { signal?: AbortSignal }): Promise<void>;
  list(input: { sessionID: string }): Promise<readonly { id: string; state?: { status?: string } }[]>;
}

export interface ConversationApi extends ConversationDeliveryApi {
  checkpoint?(id: string, messageID: string): Promise<CheckpointDetails | null>;
  create(input: CreateConversation & { parentID?: string; permissions?: Session['permissions'] }): Promise<Session>;
  list(input: SessionListOptions): Promise<SessionPage>;
  get(id: string, options?: { signal: AbortSignal }): Promise<Session>;
  remove(id: string): Promise<void>;
  rename(id: string, title: string): Promise<void>;
  view(id: string, idle: number): Promise<void>;
  userMessageID(id: string, number: number): Promise<string | undefined>;
  finalReplyIDs?(id: string): Set<string>;
  toolFiles: ConversationStorage['outputs']['references'];
  attachment: ConversationStorage['outputs']['attachment'];
  messages(id: string, options: MessageListOptions): Promise<MessagePage>;
  message(id: string, messageID: string): Promise<MessageRecord>;
  inbox(id: string): Promise<Array<{ delivery?: 'queue' | 'steer'; info: import('@openchamber/sdk/conversations/model').UserMessage | import('@openchamber/sdk/conversations/model').SyntheticMessage; parts: import('@openchamber/sdk/conversations/model').Part[] | null }>>;
  cancelInbox(id: string, messageID: string): Promise<void>;
  model(id: string, model: ModelSelection): Promise<void>;
  agent(id: string, agent: string): Promise<void>;
  interrupt(id: string): Promise<{ interrupted: boolean }>;
  compact(id: string): Promise<void>;
  catalog(sessionID?: string, includeProviders?: boolean, types?: string[]): Promise<ProviderCatalog>;
  providers(): Promise<Provider[]>;
  agents(): Promise<Agent[]>;
  pendingForms(): Promise<FormRequest[]>;
  pendingPermissions(): Promise<PermissionRequest[]>;
  replyPermission(id: string, requestID: string, decision: 'once' | 'always' | 'reject', message?: string): Promise<void>;
  configuration(): Promise<ConversationConfiguration>;
  statuses(): Promise<Record<string, SessionStatus>>;
  stageRevert(id: string, messageID: string): Promise<NonNullable<Session['revert']>>;
  clearRevert(id: string): Promise<void>;
  commitRevert(id: string): Promise<void>;
  fork(id: string, before?: string, metadata?: Session['metadata'], register?: (child: Session) => void): Promise<Session>;
  form: ConversationForms;
}
