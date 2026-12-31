import type { ContextPartMetadata } from '@/lib/messages/contextParts';
import type { SpaceMark } from '@/lib/spaces/spaces-store';
import type { Agent } from './catalog';
import type { FormValue } from './requests';
import type { Message, Metadata, ModelSelection, Part, Session, SyntheticMessage, UserMessage } from './model';
import type { CheckpointDetails, MessagePage, ProviderCatalog, SessionPage as ConversationPage } from '@openchamber/sdk/conversations/http';

export type SessionPage = ConversationPage & {
  spaces?: SpaceMark[];
};

export type SessionListOptions = {
  directory?: string | null;
  global?: boolean;
  limit?: number;
  order?: 'asc' | 'desc';
  search?: string;
  cursor?: string;
  parentID?: string | null;
};

export type PendingInboxMessage = { info: UserMessage | SyntheticMessage; parts: Part[] | null; delivery?: 'steer' | 'queue' };
export type { MessagePage, ProviderCatalog } from '@openchamber/sdk/conversations/http';
export type SkillMentions = { names: readonly string[]; instructionFor: (names: readonly string[]) => string | null };
export type SyntheticContextInput = { id?: string; text: string; metadata?: ContextPartMetadata; description?: string };
export type SendMessageInput = {
  runtimeKey?: string;
  id: string;
  model?: ModelSelection;
  agent?: string;
  providerID: string;
  text: string;
  files?: Array<{ id?: string; type: 'file'; mime: string; filename?: string; url: string }>;
  context?: SyntheticContextInput[];
  messageId?: string;
  agentMentions?: Array<{ name: string; source?: { value: string; start: number; end: number } }>;
  metadata?: Metadata;
  delivery?: 'steer' | 'queue';
  directory?: string | null;
  skills?: SkillMentions;
  beforeSend?: () => void;
  commitRevert?: () => Promise<void>;
};

export interface ConversationClient {
  listSessionsPage(options?: SessionListOptions): Promise<SessionPage>;
  listSessions(directory?: string | null): Promise<Session[]>;
  createSession(params?: { id?: string; title?: string; agent?: string; model?: ModelSelection; metadata?: Metadata; backendID?: string }, directory?: string | null): Promise<Session>;
  getSession(id: string, directory?: string | null, signal?: AbortSignal): Promise<Session>;
  getSessionUnscoped(id: string): Promise<Session>;
  captureSessionCleanup(directory: string | null | undefined, runtimeKey: string, backendID?: string): Promise<(sessionID: string) => Promise<void>>;
  deleteSession(id: string, directory?: string | null): Promise<boolean>;
  deleteSessionBatch?(ids: string[], blocked: string[]): Promise<{ deletedIds: string[]; failedIds: string[]; errors: Record<string, string> }>;
  renameSession(id: string, title: string, directory?: string | null): Promise<void>;
  viewSession(id: string, idle: number, directory?: string | null): Promise<void>;
  getSessionMessages(id: string, options?: { limit?: number; cursor?: string; order?: 'asc' | 'desc'; partShells?: boolean }, directory?: string | null): Promise<MessagePage>;
  getSessionMessage(id: string, messageID: string, directory?: string | null): Promise<{ info: Message; parts: Part[] }>;
  getCheckpoint?(id: string, messageID: string, directory?: string | null): Promise<CheckpointDetails | null>;
  getToolContentMessage(id: string, messageID: string, directory: string): Promise<{ info: Message; parts: Part[] }>;
  getSessionInbox(id: string, directory?: string | null): Promise<readonly PendingInboxMessage[]>;
  cancelSessionInbox(id: string, messageID: string, directory?: string | null): Promise<void>;
  switchSessionModel(id: string, model: ModelSelection, directory?: string | null): Promise<void>;
  switchSessionAgent(id: string, agent: string, directory?: string | null): Promise<void>;
  applySendSelection(id: string, selection: { model?: ModelSelection; agent?: string }, directory: string | null | undefined, runtimeKey: string | undefined): Promise<void>;
  sendMessage(input: SendMessageInput): Promise<string>;
  abortSession(id: string, directory?: string | null): Promise<boolean>;
  compactSession(id: string, directory?: string | null): Promise<void>;
  getProvidersForConfig(directory?: string | null, options?: { fresh?: boolean; sessionID?: string }): Promise<ProviderCatalog>;
  listAgents(directory?: string | null): Promise<Agent[]>;
  replyToPermission(sessionID: string, requestID: string, reply: 'once' | 'always' | 'reject', options?: { message?: string; directory?: string | null }): Promise<boolean>;
  replyToForm(sessionID: string, formID: string, answer: Record<string, FormValue>, directory?: string | null): Promise<boolean>;
  cancelForm(sessionID: string, formID: string, directory?: string | null, message?: string): Promise<boolean>;
  stageRevert(id: string, messageID: string, options?: { directory?: string | null }): Promise<NonNullable<Session['revert']>>;
  clearRevert(id: string, directory?: string | null): Promise<void>;
  commitRevert(id: string, directory?: string | null): Promise<void>;
  transferSession?(id: string, directory: string): Promise<Session>;
  retryTransferSession?(id: string, directory?: string): Promise<void>;
  forkSession(id: string, options?: { before?: string; directory?: string | null; metadata?: Metadata }): Promise<Session>;
}
