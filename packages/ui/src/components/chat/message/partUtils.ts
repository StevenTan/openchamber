import { isInvisibleText } from '@/lib/invisibleText';
import { readContextPart } from '@/lib/messages/contextParts';
import type { Part } from '@/lib/opencode/model';
import { extractTerminalContexts } from '@/lib/messages/terminalContext';

export const COLLAPSED_USER_MESSAGE_LINES = 10;

const ANNOTATION_KINDS = new Set(['code-comment', 'browser-annotation', 'pr-comment', 'file-quote', 'chat-quote']);

export const partitionUserMessageParts = (parts: Part[]) => {
    type TextPart = Extract<Part, { type: 'text' }>;
    const textParts: TextPart[] = [];
    const annotationParts: TextPart[] = [];
    const contextParts: TextPart[] = [];
    let contextCount = 0;
    for (const part of parts) {
        if (part.type !== 'text' || isEmptyTextPart(part)) continue;
        const context = readContextPart(part);
        if (context) {
            if (context.kind !== 'session' && context.kind !== 'session-message') {
                if (ANNOTATION_KINDS.has(context.kind)) annotationParts.push(part);
                else {
                    contextParts.push(part);
                    contextCount += 1;
                }
            }
            continue;
        }
        const terminal = extractTerminalContexts(part.text);
        if (terminal.contexts.length > 0) {
            contextParts.push({ ...part, text: part.text.slice(terminal.visibleText.length) });
            contextCount += terminal.contexts.length;
            if (!isInvisibleText(terminal.visibleText)) textParts.push({ ...part, text: terminal.visibleText });
        } else textParts.push(part);
    }
    return { textParts, annotationParts, contextParts, contextCount };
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
