import type { ChatMessageEntry } from '../lib/turns/types';
import { getReasoningRevealRequest } from '../search/reasoningReveal';

const EXPANDED_TOOLS_CACHE_MAX = 4000;
type MessageExpansion = { tools: Set<string>; collapsedReasoning: Map<string, number> };
const expandedToolsStateCache = new Map<string, MessageExpansion>();

export const readExpandedToolsCache = (messageId: string): Set<string> => {
    const cached = expandedToolsStateCache.get(messageId);
    return new Set(cached?.tools);
};

const messageExpansion = (messageId: string): MessageExpansion => {
    if (expandedToolsStateCache.size >= EXPANDED_TOOLS_CACHE_MAX && !expandedToolsStateCache.has(messageId)) {
        const oldest = expandedToolsStateCache.keys().next().value;
        if (oldest !== undefined) expandedToolsStateCache.delete(oldest);
    }
    let value = expandedToolsStateCache.get(messageId);
    if (!value) {
        value = { tools: new Set(), collapsedReasoning: new Map() };
        expandedToolsStateCache.set(messageId, value);
    }
    return value;
};

export const writeExpandedToolsCache = (messageId: string, toolId: string, expanded: boolean): void => {
    const value = messageExpansion(messageId);
    if (expanded) value.tools.add(toolId);
    else value.tools.delete(toolId);
};

export const readCollapsedReasoningRequest = (messageId: string, partId: string): number | undefined =>
    expandedToolsStateCache.get(messageId)?.collapsedReasoning.get(partId);

export const resetMessageDetails = (messages: Iterable<ChatMessageEntry>): void => {
    for (const message of messages) {
        const value = messageExpansion(message.info.id);
        for (const part of message.parts) {
            value.tools.delete(part.id);
            if (part.type === 'reasoning') value.collapsedReasoning.set(part.id, getReasoningRevealRequest(message.info.id));
        }
    }
};
