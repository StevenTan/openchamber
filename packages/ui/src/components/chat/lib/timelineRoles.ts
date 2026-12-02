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

export const isTurnOpeningNotice = (message: Message): boolean =>
    message.role === 'compaction' || isBackgroundReportEntry(message) || isForkNotice(message);

export const isSkippedTimelineMessage = (message: Message): boolean =>
    isSkippedTimelineRole(message.role) && !isBackgroundReportEntry(message) && !isForkNotice(message);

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
