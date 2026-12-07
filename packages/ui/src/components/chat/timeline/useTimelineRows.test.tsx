import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { createLiveTailStore } from './liveTailStore';
import { useTimelineRows } from './useTimelineRows';
import { buildLiveStreamingEntry } from '../lib/turns/streamingTailEntry';
import type { ChatMessageEntry } from '../lib/turns/types';

test('adds Activity when reasoning arrives only through live parts', async () => {
    const window = new Window();
    const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
    const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
    for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    const root = createRoot(document.createElement('div'));
    const messages: ChatMessageEntry[] = [
        { info: { id: 'user', sessionID: 'native', role: 'user', time: { created: 1 } }, parts: [] },
        { info: { id: 'assistant', sessionID: 'native', role: 'assistant', time: { created: 2 }, agent: 'antigravity', providerID: 'antigravity', modelID: 'gemini' }, parts: [] },
    ];
    const liveTail = createLiveTailStore();
    const turnExpansion = new Map<string, boolean>();
    let timeline!: ReturnType<typeof useTimelineRows>;
    let renders = 0;
    const Harness = () => {
        renders++;
        timeline = useTimelineRows('native', messages, { showTurnChangedFiles: false, showReasoningTraces: true, stickyUserHeader: false, defaultActivityExpanded: false, turnExpansion, liveTail });
        return null;
    };
    try {
        await act(async () => root.render(<Harness />));
        expect(timeline.rows.map(row => row.kind)).toEqual(['turn-head', 'turn-message']);
        const entry = timeline.trailingStreamingEntry!;
        const publish = async (text: string) => act(async () => {
            liveTail.set(buildLiveStreamingEntry(entry, { showTurnChangedFiles: false, livePartsByMessageId: { assistant: [
                { id: 'reasoning', sessionID: 'native', messageID: 'assistant', type: 'reasoning', text, time: { start: 2 } },
            ] } }), entry);
            liveTail.notify();
        });
        await publish('');
        expect(timeline.rows.map(row => row.kind)).toEqual(['turn-head', 'turn-activity', 'turn-fold']);
        await publish('Thinking');
        expect(timeline.rows.map(row => row.kind)).toEqual(['turn-head', 'turn-activity', 'turn-fold']);
        const activityRenders = renders;
        await publish('Thinking more');
        expect(renders).toBe(activityRenders);

        const reply = (value: string) => act(async () => {
            liveTail.set(buildLiveStreamingEntry(entry, { showTurnChangedFiles: false, livePartsByMessageId: { assistant: [
                { id: 'reasoning', sessionID: 'native', messageID: 'assistant', type: 'reasoning', text: 'Thinking', time: { start: 2 } },
                { id: 'answer', sessionID: 'native', messageID: 'assistant', type: 'text', text: value },
            ] } }), entry);
            liveTail.notify();
        });
        await reply('First');
        expect(timeline.rows.map(row => row.kind)).toEqual(['turn-head', 'turn-activity', 'turn-fold', 'turn-message']);
        const answerRenders = renders;
        await reply('First sentence');
        expect(renders).toBe(answerRenders);

        await act(async () => {
            liveTail.set(buildLiveStreamingEntry(entry, { showTurnChangedFiles: false, livePartsByMessageId: { assistant: [{
                id: 'page', type: 'tool', tool: 'openchamber_render', callID: 'page', sessionID: 'native', messageID: 'assistant',
                state: { status: 'completed', input: { action: 'render.page', html: '<p>Result</p>', title: 'Result' }, output: '{}', metadata: { openchamber: { ok: true } }, time: { start: 2, end: 3 } },
            }] } }), entry);
            liveTail.notify();
        });
        expect(timeline.rows.map(row => row.kind)).toEqual(['turn-head', 'turn-message']);
    } finally {
        await act(async () => root.unmount());
        for (const [key, descriptor] of previous) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else Reflect.deleteProperty(globalThis, key);
        }
        window.happyDOM.abort();
    }
});
