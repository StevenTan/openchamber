import { describe, expect, test } from 'bun:test';

import { CONTEXT_METADATA_KEY } from '@/lib/messages/contextParts';
import type { Metadata, Part } from '@/lib/opencode/model';
import { partitionUserMessageParts } from './partUtils';

const textPart = (id: string, text = id, metadata?: Metadata): Extract<Part, { type: 'text' }> => ({
    id,
    sessionID: 'session',
    messageID: 'message',
    type: 'text',
    text,
    metadata,
});

describe('partitionUserMessageParts', () => {
    test('keeps text separate from annotations and other attached context', () => {
        const prompt = textPart('prompt');
        const quote = textPart('quote', 'quoted material', { [CONTEXT_METADATA_KEY]: { kind: 'chat-quote', quote: 'quote', text: 'comment' } });
        const terminal = textPart('terminal', 'terminal context', { [CONTEXT_METADATA_KEY]: { kind: 'terminal', terminalId: 'shell', terminalLabel: 'Shell', startLine: 1, endLine: 1, output: 'result' } });
        const mention = textPart('mention', 'session metadata', { [CONTEXT_METADATA_KEY]: { kind: 'session', sessionId: 'other', title: 'Other' } });
        const image: Part = { id: 'image', sessionID: 'session', messageID: 'message', type: 'file', mime: 'image/png', url: 'data:image/png;base64,a' };
        expect(partitionUserMessageParts([quote, prompt, terminal, mention, image])).toEqual({ textParts: [prompt], annotationParts: [quote], contextParts: [terminal], contextCount: 1 });
    });

    test('separates legacy terminal context from the authored text without changing the source', () => {
        const block = '\n\n<terminal_context>\n- Shell lines 1-1:\n  1 | result\n\n- Shell lines 3-3:\n  3 | another result\n</terminal_context>';
        const part = textPart('legacy', `Please check${block}`);
        const split = partitionUserMessageParts([part]);
        expect(split.textParts.map(value => value.text)).toEqual(['Please check']);
        expect(split.contextParts.map(value => value.text)).toEqual([block]);
        expect(split.contextCount).toBe(2);
        expect(part.text).toBe(`Please check${block}`);
    });

    test('attachment-only messages have no authored text bubble', () => {
        const legacy = textPart('terminal', '<terminal_context>\n- Shell lines 1-1:\n  1 | result\n</terminal_context>');
        expect(partitionUserMessageParts([legacy, textPart('empty', ' ')]).textParts).toEqual([]);
    });
});
