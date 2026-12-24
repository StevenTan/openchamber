import type { Message } from '@/lib/opencode/model';
import { readDispatchedSessionResult } from '@/lib/opencode/dispatched-session';
import { readShareAnswer } from '@/lib/share-pages/answer';
import { readSubagentRun } from '@/lib/opencode/subagent-run';
import { readAsyncQuestionAnswer } from '@/lib/opencode/async-question';
import { isForkNotice } from '@/lib/opencode/session-notices';

const NOTICE_ROLES = new Set<Message['role']>(['compaction', 'shell']);

const SKIPPED_ROLES = new Set<Message['role']>([
    'synthetic',
    'system',
    'skill',
    'location-switched',
    'idle',
    'agent-switched',
    'model-switched',
]);

export const isTimelineNoticeRole = (role: Message['role']): boolean => NOTICE_ROLES.has(role);

export const isSkippedTimelineRole = (role: Message['role']): boolean => SKIPPED_ROLES.has(role);

export const isBackgroundReportEntry = (message: Message): boolean =>
    readSubagentRun(message) !== undefined
    || readDispatchedSessionResult(message) !== undefined
    || readAsyncQuestionAnswer(message) !== undefined
    || readShareAnswer(message) !== undefined;

export const readSubagentTask = (message: Message): string | undefined => {
    if (message.role !== 'synthetic' || message.origin !== 'agent') return undefined;
    if (message.metadata?.senderID) return message.description === undefined ? message.text : undefined;
    return /^You are the subagent at \/root\/[^\n]+\n\n(.*)$/s.exec(message.text)?.[1];
};

export const isTurnOpeningNotice = (message: Message): boolean =>
    message.role === 'compaction' || isBackgroundReportEntry(message) || isForkNotice(message) || readSubagentTask(message) !== undefined;

export const isSkippedTimelineMessage = (message: Message): boolean =>
    isSkippedTimelineRole(message.role) && !isTurnOpeningNotice(message);

export const isMidTurnCompaction = (messages: readonly { info: Message }[], index: number): boolean => {
    const message = messages[index].info;
    if (message.role !== 'compaction' || message.reason !== 'auto') return false;
    let before = index - 1;
    while (before >= 0 && isSkippedTimelineMessage(messages[before].info)) before--;
    const previous = messages[before]?.info;
    if (previous?.role !== 'assistant') return previous?.role === 'user' || (previous?.role === 'compaction' && previous.reason === 'auto');
    if (previous.error) return false;
    if (!previous.finish || previous.finish === 'tool-calls') return true;
    return previous.finish === 'stop' && messages[index + 1]?.info.role === 'assistant';
};

export const createNoticeTurnSplitter = () => {
    let afterAnswer = false;
    let noticeIndex = -1;
    return (message: Message, index: number): number => {
        if (message.role === 'assistant') {
            const splitAt = noticeIndex;
            afterAnswer = message.finish === 'stop';
            noticeIndex = -1;
            return splitAt;
        }
        if (afterAnswer && isSkippedTimelineMessage(message)) {
            noticeIndex = index;
            return -1;
        }
        afterAnswer = false;
        noticeIndex = -1;
        return -1;
    };
};
