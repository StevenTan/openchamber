import { isInvisibleText } from '@/lib/invisibleText';
import { readContextPart } from '@/lib/messages/contextParts';
import type { Part } from '@/lib/opencode/model';

export const COLLAPSED_USER_MESSAGE_LINES = 10;

/**
 * The context parts a collapsed user message leaves out. The message gets ten
 * lines: its own text takes what it needs and context rows get the rest, so
 * the text always stays. Session mentions draw no row and do not count.
 */
export const contextPartsPastCollapse = (parts: Part[], textLines: number): ReadonlySet<Part> => {
    const rows = parts.filter((part) => {
        const context = readContextPart(part);
        return context !== null && context.kind !== 'session' && context.kind !== 'session-message';
    });
    return new Set(rows.slice(Math.max(0, COLLAPSED_USER_MESSAGE_LINES - textLines)));
};

const isValidPart = (part: unknown): part is Part => {
    return Boolean(part && typeof part === 'object' && typeof (part as { type?: unknown }).type === 'string');
};

export const normalizeParts = (parts: Part[]): Part[] => {
    return parts.filter(isValidPart);
};

export const extractTextContent = (part: Part): string => {
    return part.type === 'text' || part.type === 'reasoning' ? part.text : '';
};

export const isEmptyTextPart = (part: Part): boolean => {
    if (part.type !== 'text') {
        return false;
    }
    return isInvisibleText(part.text);
};

interface VisibleFilterOptions {
    includeReasoning?: boolean;
}

export const filterVisibleParts = (parts: Part[], options: VisibleFilterOptions = {}): Part[] => {
    const { includeReasoning = true } = options;
    const validParts = normalizeParts(parts);
    if (includeReasoning) return validParts;
    return validParts.filter((part) => part.type !== 'reasoning');
};
