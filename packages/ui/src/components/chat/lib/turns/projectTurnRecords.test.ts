import { describe, expect, test } from 'bun:test';
import type { Message, Part } from '@/lib/opencode/model';
import { attachSyntheticContext } from '../attachSyntheticContext';
import { readSubagentTask } from '../timelineRoles';
import { projectTurnRecords } from './projectTurnRecords';
import type { ChatMessageEntry } from './types';
import { buildTurnWindowModel, updateTurnWindowModelIncremental } from './windowTurns';

function createMessageEntry({
    id,
    role,
    createdAt,
}: {
    id: string;
    role: 'user' | 'assistant' | 'system';
    createdAt: number;
}): ChatMessageEntry {
    return {
        info: {
            id,
            role,
            time: { created: createdAt },
        } as Message,
        parts: [] as Part[],
    };
}

describe('projectTurnRecords', () => {
    test('opens child turns on the delegated task and follow-up, keeping peer mail within the turn', () => {
        const task: ChatMessageEntry = {
            info: {
                id: 'task', sessionID: 'child', role: 'synthetic', origin: 'agent', description: 'review', time: { created: 1 },
                text: 'You are the subagent at /root/review. Your parent agent is /root.\n\nReview the change.\n\nCheck the tests.',
            },
            parts: [],
        };
        const reply = createMessageEntry({ id: 'reply', role: 'assistant', createdAt: 2 });
        const followUp: ChatMessageEntry = {
            info: {
                id: 'followup', sessionID: 'child', role: 'synthetic', origin: 'agent', time: { created: 4 },
                metadata: { senderID: 'parent' }, text: 'Check the fix.',
            },
            parts: [],
        };
        const mail = { ...followUp, info: { ...followUp.info, id: 'mail', description: 'peer', time: { created: 3 } } };
        const next = createMessageEntry({ id: 'next', role: 'assistant', createdAt: 5 });
        const messages = [task, reply, mail, followUp, next];
        const projection = projectTurnRecords(attachSyntheticContext(messages));
        expect(readSubagentTask(task.info)).toBe('Review the change.\n\nCheck the tests.');
        expect(readSubagentTask(followUp.info)).toBe('Check the fix.');
        expect(projection.turns.map(turn => turn.turnId)).toEqual(['task', 'followup']);
        expect(projection.turns.map(turn => turn.assistantMessageIds)).toEqual([['reply'], ['next']]);
        expect(buildTurnWindowModel(messages).turnIds).toEqual(['task', 'followup']);
    });

    test('keeps the fork divider outside inherited and new-turn activity', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const notice: ChatMessageEntry = {
            info: { id: 'msg_fork_notice_ses_1', sessionID: 'ses_1', role: 'synthetic', time: { created: 3 }, text: 'Fork context', description: 'Fork notice' },
            parts: [],
        };
        const next = createMessageEntry({ id: 'u2', role: 'user', createdAt: 4 });
        const projection = projectTurnRecords([user, notice, next]);
        expect(projection.turns.map(turn => turn.turnId)).toEqual(['u1', notice.info.id, 'u2']);
        expect(projection.turns.every(turn => !turn.waitingNotices?.length && !turn.activityParts.length)).toBe(true);
    });
    test('keeps a notice before the first step in the prompt\'s turn', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const notice: ChatMessageEntry = {
            info: { id: 'n1', sessionID: 'ses_1', role: 'synthetic', time: { created: 2 }, text: 'wait', description: 'Waiting for quota reset' },
            parts: [],
        };

        const first = projectTurnRecords([user]);
        const projection = projectTurnRecords([user, notice], { previousProjection: first });

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.waitingNotices).toEqual([notice]);
        expect(projection.ungroupedMessageIds.size).toBe(0);
        expect(projection.turns[0]).not.toBe(first.turns[0]!);
    });

    test('leaves a notice after an answer between the turns', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const answer = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2 });
        const notice: ChatMessageEntry = {
            info: { id: 'n1', sessionID: 'ses_1', role: 'synthetic', time: { created: 3 }, text: 'x', description: 'Loaded AGENTS.md' },
            parts: [],
        };

        const projection = projectTurnRecords([user, answer, notice]);

        expect(projection.turns[0]?.waitingNotices).toBeUndefined();
        expect([...projection.ungroupedMessageIds]).toEqual(['n1']);
    });

    test('groups assistant replies under their parent user turn', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2 });

        const projection = projectTurnRecords([user, assistant]);

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.turnId).toBe('u1');
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1']);
        expect(projection.ungroupedMessageIds.size).toBe(0);
    });

    test('splits consecutive assistant replies across the user turns they follow', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2 });
        const user2 = createMessageEntry({ id: 'u2', role: 'user', createdAt: 3 });
        const assistant2 = createMessageEntry({ id: 'a2', role: 'assistant', createdAt: 4 });

        const projection = projectTurnRecords([user1, assistant1, user2, assistant2]);

        expect(projection.turns).toHaveLength(2);
        expect(projection.turns[0]?.turnId).toBe('u1');
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1']);
        expect(projection.turns[1]?.turnId).toBe('u2');
        expect(projection.turns[1]?.assistantMessageIds).toEqual(['a2']);
        expect(projection.ungroupedMessageIds.size).toBe(0);
    });

    test('does not render an assistant reply that arrives before any user turn', () => {
        // A page loaded from the middle of a session can start on an assistant
        // message; it has no turn to belong to and must not invent one.
        const orphan = createMessageEntry({ id: 'a0', role: 'assistant', createdAt: 1 });
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 2 });
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 3 });

        const projection = projectTurnRecords([orphan, user1, assistant1]);

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.turnId).toBe('u1');
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1']);
        expect(projection.ungroupedMessageIds.has('a0')).toBe(false);
        expect(projection.indexes.messageToTurnId.has('a0')).toBe(false);
    });

    test('does not render orphan assistant messages as standalone ungrouped entries', () => {
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 1 });

        const projection = projectTurnRecords([assistant]);

        expect(projection.turns).toHaveLength(0);
        expect(projection.ungroupedMessageIds.has('a1')).toBe(false);
        expect(projection.indexes.messageToTurnId.has('a1')).toBe(false);
    });

    test('opens a turn at a subagent run report so the parent reply renders under it', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2 });
        const report: ChatMessageEntry = {
            info: {
                id: 's1',
                sessionID: 'ses_1',
                role: 'synthetic',
                time: { created: 3 },
                text: '<subagent sessionID="ses_child" state="completed" description="review">\nok\n</subagent>',
                metadata: { source: 'subagent', childID: 'ses_child', state: 'completed' },
            },
            parts: [],
        };
        const reaction = createMessageEntry({ id: 'a2', role: 'assistant', createdAt: 4 });

        const projection = projectTurnRecords([user, assistant, report, reaction]);

        expect(projection.turns.map((turn) => turn.turnId)).toEqual(['u1', 's1']);
        expect(projection.turns[1]?.assistantMessageIds).toEqual(['a2']);
        expect(projection.ungroupedMessageIds.has('s1')).toBe(false);
    });

    test('keeps automatic compaction in the running turn, but lets manual and standalone notices open turns', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const before = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2 });
        const compaction: ChatMessageEntry = {
            info: { id: 'c1', sessionID: 'ses_1', role: 'compaction', time: { created: 3 }, status: 'completed', reason: 'auto', summary: 'Objective' },
            parts: [],
        };
        const after = createMessageEntry({ id: 'a2', role: 'assistant', createdAt: 4 });

        const messages = [user, before, compaction, after];
        const projection = projectTurnRecords(messages);
        expect(projection.turns.map((turn) => turn.turnId)).toEqual(['u1']);
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1', 'a2']);
        expect(projection.ungroupedMessageIds.has('c1')).toBe(false);
        expect(buildTurnWindowModel(messages).turnIds).toEqual(['u1']);
        const start = [user, before];
        expect(updateTurnWindowModelIncremental(buildTurnWindowModel(start), start, [...start, compaction])?.turnIds).toEqual(['u1']);
        const notice: ChatMessageEntry = {
            info: { id: 'n1', sessionID: 'ses_1', role: 'synthetic', time: { created: 2 }, text: 'wait', description: 'Waiting for quota reset' }, parts: [],
        };
        expect(buildTurnWindowModel([...start, notice, compaction, after]).turnIds).toEqual(['u1']);
        expect(projectTurnRecords([user, compaction, notice]).turns[0].waitingNotices).toEqual([compaction, notice]);
        const stopped: ChatMessageEntry = { info: { id: 'stop', role: 'assistant', sessionID: 'ses_1', time: { created: 2 }, agent: 'antigravity', providerID: 'antigravity', modelID: 'model', finish: 'stop' }, parts: [] };
        const settled = [user, stopped, compaction];
        expect(projectTurnRecords(settled).turns.map(turn => turn.turnId)).toEqual(['u1', 'c1']);
        const resumed = [...settled, after];
        expect(projectTurnRecords(resumed).turns.map(turn => turn.turnId)).toEqual(['u1']);
        const window = updateTurnWindowModelIncremental(buildTurnWindowModel(settled), settled, resumed) ?? buildTurnWindowModel(resumed);
        expect(window.turnIds).toEqual(['u1']);
        expect(projectTurnRecords([compaction, after]).turns[0]?.assistantMessageIds).toEqual(['a2']);
        const manual: ChatMessageEntry = { info: { role: 'compaction', id: 'm1', sessionID: 'ses_1', time: { created: 3 }, status: 'completed', reason: 'manual', summary: 'Objective' }, parts: [] };
        expect(projectTurnRecords([user, before, manual, after]).turns.map(turn => turn.turnId)).toEqual(['u1', 'm1']);
    });

    test('keeps non-assistant orphan messages available as ungrouped entries', () => {
        const system = createMessageEntry({ id: 's1', role: 'system', createdAt: 1 });

        const projection = projectTurnRecords([system]);

        expect(projection.turns).toHaveLength(0);
        expect(projection.ungroupedMessageIds.has('s1')).toBe(true);
    });

    test('reuses unchanged turn records from the previous projection', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2 });
        const user2 = createMessageEntry({ id: 'u2', role: 'user', createdAt: 3 });
        const assistant2 = createMessageEntry({ id: 'a2', role: 'assistant', createdAt: 4 });
        const initial = projectTurnRecords([user1, assistant1, user2, assistant2]);
        const updatedAssistant2 = {
            ...assistant2,
            parts: [{ type: 'text', text: 'stream update' } as Part],
        };

        const next = projectTurnRecords([user1, assistant1, user2, updatedAssistant2], {
            previousProjection: initial,
        });

        expect(next.turns[0]).toBe(initial.turns[0]);
        expect(next.turns[1]).not.toBe(initial.turns[1]);
    });

    test('hydrates updated turns when a previous projection exists but no turn is reusable', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2 });
        const initial = projectTurnRecords([user, assistant]);
        const updatedAssistant = {
            ...assistant,
            parts: [{ id: 'tool_1', type: 'tool', tool: 'bash', state: { status: 'completed' } } as Part],
        };

        const next = projectTurnRecords([user, updatedAssistant], {
            previousProjection: initial,
        });

        expect(next.turns).toHaveLength(1);
        expect(next.turns[0]).not.toBe(initial.turns[0]);
        expect(next.turns[0]?.hasTools).toBe(true);
        expect(next.turns[0]?.activityParts).toHaveLength(1);
        expect(next.turns[0]?.stream.isStreaming).toBe(true);
        expect(next.turns[0]?.stream.isRetrying).toBe(false);
    });

    test('reuses the whole turns array when every turn is unchanged', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2 });
        const initial = projectTurnRecords([user, assistant]);

        const next = projectTurnRecords([user, assistant], {
            previousProjection: initial,
        });

        expect(next.turns).toBe(initial.turns);
        expect(next.turns[0]).toBe(initial.turns[0]);
    });

    test('merges turns started by hidden user messages when merging is enabled', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        user1.parts = [{ id: 'p1', type: 'text', text: 'visible prompt' } as Part];
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2 });
        const hiddenUser = createMessageEntry({ id: 'u2', role: 'user', createdAt: 3 });
        const assistant2 = createMessageEntry({ id: 'a2', role: 'assistant', createdAt: 4 });

        const projection = projectTurnRecords([user1, assistant1, hiddenUser, assistant2], {
            mergeHiddenUserTurns: true,
        });

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.turnId).toBe('u1');
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1', 'a2']);
        expect(projection.ungroupedMessageIds.has('u2')).toBe(false);
    });

    test('keeps hidden user messages as separate turns when merging is disabled', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2 });
        const hiddenUser = createMessageEntry({ id: 'u2', role: 'user', createdAt: 3 });
        const assistant2 = createMessageEntry({ id: 'a2', role: 'assistant', createdAt: 4 });

        const projection = projectTurnRecords([user1, assistant1, hiddenUser, assistant2]);

        expect(projection.turns).toHaveLength(2);
        expect(projection.turns[1]?.turnId).toBe('u2');
    });

    test('does not merge a hidden user message when there is no previous turn', () => {
        const hiddenUser = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2 });

        const projection = projectTurnRecords([hiddenUser, assistant], {
            mergeHiddenUserTurns: true,
        });

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.turnId).toBe('u1');
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1']);
    });

    test('chains merges across consecutive hidden user messages', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        user1.parts = [{ id: 'p1', type: 'text', text: 'visible prompt' } as Part];
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2 });
        const hidden1 = createMessageEntry({ id: 'u2', role: 'user', createdAt: 3 });
        const assistant2 = createMessageEntry({ id: 'a2', role: 'assistant', createdAt: 4 });
        const hidden2 = createMessageEntry({ id: 'u3', role: 'user', createdAt: 5 });
        const assistant3 = createMessageEntry({ id: 'a3', role: 'assistant', createdAt: 6 });

        const projection = projectTurnRecords([user1, assistant1, hidden1, assistant2, hidden2, assistant3], {
            mergeHiddenUserTurns: true,
        });

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1', 'a2', 'a3']);
    });

    test('keeps assistant text out of the activity, around a pending question too', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        user.parts = [{ id: 'p1', type: 'text', text: 'prompt' } as Part];
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2 });
        // The turn is blocked waiting for the user's answer: no finish and a
        // pending question tool part, with context text before the question.
        assistant.parts = [
            { id: 'ap1', type: 'text', text: 'context before the question' } as Part,
            {
                id: 'ap2',
                type: 'tool',
                callID: 'c1',
                tool: 'question',
                state: { status: 'pending' },
            } as Part,
        ];

        const projection = projectTurnRecords([user, assistant]);

        const turn = projection.turns[0];
        expect(turn?.activityParts.map((activity) => [activity.partIndex, activity.kind])).toEqual([[1, 'tool']]);
    });
});
