import { expect, test } from 'bun:test';
import { buildTimelineRows } from '../lib/turns/timelineRows';
import { projectTurnRecords } from '../lib/turns/projectTurnRecords';
import type { ChatMessageEntry } from '../lib/turns/types';
import { readExpandedToolsCache, writeExpandedToolsCache, readCollapsedReasoningRequest } from '../message/messageExpansionCache';
import { isReasoningRevealTarget, requestReasoningReveal } from '../search/reasoningReveal';
import { resetActivityDetails } from './resetActivityDetails';

test('closing a group resets its details while preserving another group in the same message', () => {
    const message: ChatMessageEntry = {
        info: { id: 'reset-details', sessionID: 's', role: 'assistant', time: { created: 2, completed: 3 },
            modelID: 'm', providerID: 'p', agent: 'build', cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, finish: 'stop' },
        parts: [
            { type: 'tool', id: 'first', callID: 'first', sessionID: 's', messageID: 'reset-details', tool: 'shell',
                state: { status: 'completed', input: { command: 'pwd' }, output: '/project', metadata: {}, time: { start: 1, end: 2 } } },
            { type: 'reasoning', id: 'existing-reasoning', sessionID: 's', messageID: 'reset-details', text: 'Thinking', time: { start: 2 } },
            { type: 'text', id: 'progress', text: 'Progress', sessionID: 's', messageID: 'reset-details' },
            { type: 'tool', id: 'second', callID: 'second', sessionID: 's', messageID: 'reset-details', tool: 'shell',
                state: { status: 'completed', input: { command: 'ls' }, output: 'file', metadata: {}, time: { start: 1, end: 2 } } },
        ],
    };
    const turns = projectTurnRecords([
        { info: { id: 'reset-user', role: 'user', sessionID: 's', time: { created: 1 } }, parts: [] }, message,
    ]).turns;
    const entries = turns.map(turn => ({ kind: 'turn' as const, key: `turn:${turn.turnId}`, turn, isLastTurn: true }));
    const options = { collapsedActivity: true, expandedTurns: new Map<string, boolean>(), showReasoningTraces: true };
    const rows = buildTimelineRows(entries, options, []);
    const groups = rows.filter(row => row.kind === 'turn-fold');
    writeExpandedToolsCache(message.info.id, 'first', true);
    writeExpandedToolsCache(message.info.id, 'second', true);
    requestReasoningReveal(message.info.id);
    const keys = resetActivityDetails(groups[0], rows);
    expect(keys).toEqual([groups[0].key]);
    expect(readExpandedToolsCache(message.info.id)).toEqual(new Set(['second']));
    expect(isReasoningRevealTarget(message.info.id)).toBe(true);
    expect(readCollapsedReasoningRequest(message.info.id, 'existing-reasoning')).toBeGreaterThan(0);
    writeExpandedToolsCache(message.info.id, 'second', false);
    expect(readExpandedToolsCache(message.info.id).has('first')).toBe(false);
    const activity = rows.find(row => row.kind === 'turn-activity')!;
    const collapsedKeys = resetActivityDetails(activity, rows);
    const expandedTurns = new Map([...groups.map(group => [group.key, true] as const), ...collapsedKeys.map(key => [key, false] as const)]);
    const reopened = buildTimelineRows(entries, { ...options, expandedTurns }, rows).filter(row => row.kind === 'turn-fold');
    expect(reopened.map(row => row.expanded)).toEqual([false, false]);
    expect(readExpandedToolsCache(message.info.id).size).toBe(0);
    expect(readCollapsedReasoningRequest(message.info.id, 'new-reasoning')).toBeUndefined();
    requestReasoningReveal(null);
});
