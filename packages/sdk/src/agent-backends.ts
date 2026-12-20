import type { AssistantMessage, InputOrigin, SessionOutcome, StructuredError, Session } from './conversations/model.js';
import type { NewSessionResponse, SessionNotification, ContentBlock } from '@agentclientprotocol/sdk';
import type { TurnDiffReference } from './turn-diffs.js';
import type { z } from 'zod';
import type { ConversationContext } from './conversations/http.js';
export { recordedTurnDiffSchema, recordedTurnDiffEntrySchema, turnDiffReferenceSchema, type TurnDiffReference, turnDiffActionResultSchema, type TurnDiffActionResult, fileNodeSchema, type FileNode } from './turn-diffs.js';

export interface AcpTokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

export interface LegacyAcpTurn {
  id: string;
  assistantID: string;
  modelID: string;
  text: string;
  files: Array<{ mime: string; filename?: string | undefined; url: string }>;
  created: number;
  completed?: number;
  error?: string;
  variant?: string;
  updates: SessionNotification['update'][];
  followups: Array<{ id: string; text: string; files: LegacyAcpTurn['files']; created: number; updateIndex: number; toolCallCount: number; inputContext?: ConversationContext[] | undefined; modelID?: string; variant?: string }>;
  tokens?: AcpTokenUsage;
  context?: { used: number; limit: number };
  fileDiff?: TurnDiffReference;
  toolCalls?: AgentToolCall[];
  inputContext?: ConversationContext[] | undefined;
}

export interface AcpInputUsage {
  inputIndex: number;
  generation?: number;
  modelID?: string;
  tokens: AcpTokenUsage;
  context: NonNullable<AssistantMessage['context']>;
}

export interface AcpTurn {
  id: string;
  created: number;
  completed?: number;
  outcome?: SessionOutcome;
  stopReason?: string;
  error?: StructuredError;
  inputs: Array<{ id: string; assistantID: string; created: number; modelID: string; variant?: string; origin?: InputOrigin; nativeIndex: number; contextIDs: string[]; nativeInput?: boolean }>;
  usage: AcpInputUsage[];
  fileDiff?: TurnDiffReference;
}

export interface AgentToolCall {
  id: string;
  callID: string;
  namespace: string;
  name: string;
  input: Record<string, z.infer<ReturnType<typeof z.json>> | undefined>;
  started: number;
  completed?: number;
  updateIndex?: number;
  metadata?: Record<string, z.infer<ReturnType<typeof z.json>> | undefined>;
  result?: { content: Array<{ type: string; text?: string | undefined; data?: string | undefined; mimeType?: string | undefined }>; structuredContent?: Record<string, z.infer<ReturnType<typeof z.json>> | undefined> | undefined; _meta?: Record<string, z.infer<ReturnType<typeof z.json>> | undefined> | undefined; isError?: boolean | undefined };
  error?: string;
  messageID?: string;
  partID?: string;
  turnID?: string;
}

export interface AcpConversation {
  id: string;
  nativeID: string;
  directory: string;
  title: string;
  created: number;
  updated: number;
  viewed?: number;
  draft: boolean;
  config: NonNullable<NewSessionResponse['configOptions']>;
  turns: AcpTurn[];
  tokens?: AcpTokenUsage;
  archived?: number | null;
  metadata?: Record<string, z.infer<ReturnType<typeof z.json>> | undefined> | undefined;
  revert?: { messageID: string };
  fork?: Session['fork'];
}

export type AcpConversationEvent =
  | { type: 'session'; session: AcpConversation; created?: boolean }
  | { type: 'deleted'; sessionID: string; directory: string }
  | { type: 'turn'; sessionID: string; directory: string; turn: AcpTurn; session: AcpConversation }
  | { type: 'update'; sessionID: string; directory: string; turnID: string; update: SessionNotification['update']; turn: AcpTurn; session: AcpConversation }
  | { type: 'control'; payload: unknown; directory: string }
  | { type: 'reverted'; session: AcpConversation; messageID: string }
  | { type: 'forked'; session: AcpConversation; parentID: string };

export interface AcpSend {
  text: string;
  id: string;
  files: LegacyAcpTurn['files'];
  context: ConversationContext[];
  metadata?: ConversationContext['metadata'];
  description?: string | undefined;
  role?: 'synthetic';
  origin?: InputOrigin | undefined;
}

export type AcpPrompt = ContentBlock[];

export type AntigravityAuthentication =
  | { phase: 'idle' | 'starting' | 'verifying' | 'succeeded' | 'cancelled' }
  | { phase: 'waiting'; authorizationUrl: string }
  | { phase: 'failed'; message: string };

