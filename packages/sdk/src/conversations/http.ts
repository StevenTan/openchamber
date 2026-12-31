import { z } from 'zod';
import { parseMetadata } from './metadata.js';
import type { Model, Provider } from './catalog.js';
import type { Message, Metadata, ModelSelection, Part, Session, InputOrigin } from './model.js';

export const checkpointSpans = z.array(z.tuple([
  z.enum(['user', 'assistant', 'tool', 'other']), z.number().int().nonnegative(), z.number().int().positive(),
]));
export type CheckpointSpan = z.infer<typeof checkpointSpans>[number];
const count = z.number().int().nonnegative();
export const checkpointTokens = z.object({ summary: count, user: count, assistant: count, tool: count, total: count });
export type CheckpointTokens = z.infer<typeof checkpointTokens>;
type CheckpointIndex = { spans?: CheckpointSpan[]; tokens?: CheckpointTokens };
export function checkpointIndex(metadata?: Metadata) {
  const spans = parseMetadata(checkpointSpans, metadata?.openchamberHistorySpans).data;
  const tokens = parseMetadata(checkpointTokens, metadata?.openchamberHistoryO200k).data;
  const index: CheckpointIndex = {};
  if (spans) index.spans = spans;
  if (tokens) index.tokens = tokens;
  return index;
}

export type CheckpointItem = { role: string } & (({ text: string } & CheckpointIndex) | { encryptedBytes: number });
export type CheckpointDetails = { items: CheckpointItem[]; pending?: boolean; partial?: boolean; reconstructed?: boolean };

export type ProviderCatalog = { providers: Provider[]; models: Model[]; default?: ModelSelection | undefined };
export type MessageRecord = { info: Message; parts: Part[] };
export type MessagePage = { items: MessageRecord[]; cursor: { previous?: string | undefined; next?: string | undefined } };
export type SessionPage = { sessions: Session[]; cursor: { previous?: string | undefined; next?: string | undefined }; spaces?: Array<{ id: string; name: string; taskTitle?: { title: string; by: 'user' | 'agent' } | null | undefined; state: 'complete' | 'partial' | 'stale' | 'unknown'; projectDirectory: string | null; directory: string | null }> | undefined; unavailableBackends?: string[] };
export type CreateConversation = { id?: string | undefined; title?: string | undefined; agent?: string | undefined; model?: ModelSelection | undefined; metadata?: Metadata | undefined; backendID?: string | undefined; directory?: string | undefined | null };
export type ConversationContext = { id?: string | undefined; text: string; description?: string | undefined; metadata?: Metadata | undefined; origin?: InputOrigin | undefined };
export type ConversationPrompt = {
  id: string; text: string; files: Array<{ mime: string; filename?: string | undefined; url: string }>;
  context: ConversationContext[];
  agents: Array<{ name: string; mention?: { start: number; end: number; text: string } | undefined }>;
  skills: Array<{ id: string }>; metadata?: Metadata | undefined; delivery?: 'steer' | 'queue' | undefined;
};
export type ConversationSkills = { attached: Array<{ id: string; name: string }>; unresolved: string[] };
export type SessionListOptions = { directory?: string | undefined | null; global?: boolean | undefined; limit?: number | undefined; order?: 'asc' | 'desc' | undefined; search?: string | undefined; cursor?: string | undefined; parentID?: string | undefined | null };
export type MessageListOptions = { limit?: number | undefined; cursor?: string | undefined; order?: 'asc' | 'desc' | undefined; partShells?: boolean | undefined };
export type ConversationConfiguration = { defaultAgent?: string | undefined; defaultModel?: string | undefined };
export type ConversationLocation = { directory: string; project: { id: string; directory: string; canonical: string } };
