import type { TurnDiffReference } from '@openchamber/sdk/agent-backends';
import type { Message, Part } from '@/lib/opencode/model';

export interface ChatMessageEntry {
    info: Message;
    parts: Part[];
}

type TurnActivityKind = 'tool' | 'reasoning';

export interface TurnMessageRecord {
    messageId: string;
    role: string;
    message: ChatMessageEntry;
    order: number;
}

export interface TurnPartRecord {
    id: string;
    turnId: string;
    messageId: string;
    part: Part;
    partIndex: number;
    endedAt?: number;
}

export interface TurnActivityRecord extends TurnPartRecord {
    kind: TurnActivityKind;
}

export interface TurnChangedFile {
    file: string;
    additions?: number;
    deletions?: number;
    /** Persisted capture reference; absent for tools without capture metadata. */
    turnId?: string;
    entryID?: string;
}

export interface TurnSummaryRecord {
    text?: string;
    sourceMessageId?: string;
    sourcePartId?: string;
}

export interface TurnStreamState {
    isStreaming: boolean;
    isRetrying: boolean;
    startedAt?: number;
    completedAt?: number;
    durationMs?: number;
}

export interface TurnRecord {
    turnId: string;
    userMessageId: string;
    userMessage: ChatMessageEntry;
    headerMessageId?: string;
    messages: TurnMessageRecord[];
    assistantMessageIds: string[];
    assistantMessages: ChatMessageEntry[];
    waitingNotices?: ChatMessageEntry[];
    activityParts: TurnActivityRecord[];
    summary: TurnSummaryRecord;
    summaryText?: string;
    hasTools: boolean;
    hasReasoning: boolean;
    changedFiles?: TurnChangedFile[];
    fileDiffs?: TurnDiffReference[];
    stream: TurnStreamState;
    startedAt?: number;
    completedAt?: number;
    durationMs?: number;
}

interface TurnMessageMeta {
    turnId: string;
    messageId: string;
    userMessageId: string;
    isUserMessage: boolean;
    isAssistantMessage: boolean;
    isFirstAssistantInTurn: boolean;
    isLastAssistantInTurn: boolean;
    headerMessageId?: string;
}

export interface TurnIndexes {
    turnById: Map<string, TurnRecord>;
    messageToTurnId: Map<string, string>;
    messageMetaById: Map<string, TurnMessageMeta>;
}

export interface TurnProjectionResult {
    turns: TurnRecord[];
    indexes: TurnIndexes;
    lastTurnId: string | null;
    lastTurnMessageIds: Set<string>;
    ungroupedMessageIds: Set<string>;
}

export type Turn = Pick<TurnRecord, 'turnId' | 'userMessage' | 'assistantMessages' | 'waitingNotices'>;

export interface TurnGroupingContext {
    turnId: string;
    isFirstAssistantInTurn: boolean;
    isLastAssistantInTurn: boolean;
    opensAnswerText?: boolean;
    earlierAssistantText?: string[];
    isLatestTurn: boolean;
    summaryBody?: string;
    activityParts?: TurnActivityRecord[];
    headerMessageId?: string;
    hasTools: boolean;
    hasReasoning: boolean;
    changedFiles?: TurnChangedFile[];
    fileDiffs?: TurnDiffReference[];
    userMessageCreatedAt?: number;
    assistantVariant?: string;
    isWorking: boolean;
}
