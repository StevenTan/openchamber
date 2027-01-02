import { projectTurnSummary } from '@openchamber/sdk/conversations/turn-summary';
import { isSessionNoticePart } from '@/lib/opencode/session-notices';
import { normalizeParts } from '../message/partUtils';
import type { ChatMessageEntry } from './turns/types';

const normalizeMessageParts = (message: ChatMessageEntry): ChatMessageEntry => {
    const valid = normalizeParts(message.parts);
    let last = valid.length - 1;
    while (last >= 0 && isSessionNoticePart(valid[last])) last--;
    const parts = projectTurnSummary(message.info, valid, true, last);
    if (parts === valid && parts.length === message.parts.length) {
        return message;
    }
    return {
        ...message,
        parts,
    };
};

const normalizedMessageBySource = new WeakMap<ChatMessageEntry, ChatMessageEntry>();

export const getNormalizedMessageForDisplay = (message: ChatMessageEntry): ChatMessageEntry => {
    const cached = normalizedMessageBySource.get(message);
    if (cached) {
        return cached;
    }

    const normalized = normalizeMessageParts(message);
    normalizedMessageBySource.set(message, normalized);
    return normalized;
};
