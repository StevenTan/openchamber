import { describe, expect, test } from 'bun:test';
import type { AssistantMessage, Part, TextPart, ToolPart } from '@/lib/opencode/model';
import { answerChunkCuts } from './answerChunks';
import { projectTurnRecords } from './projectTurnRecords';
import { buildTimelineRows, type TimelineRowsOptions } from './timelineRows';
import type { TimelineEntry } from './timelineEntries';
import type { ChatMessageEntry } from './types';

const paragraph = (index: number) => `Paragraph ${index} explains one more step of the call sequence in plain words, long enough to wrap.\n\n`;
const longAnswer = Array.from({ length: 60 }, (_, index) => paragraph(index)).join('');

const textPart = (id: string, text: string, ended = true): Part => {
    const part: TextPart = { type: 'text', id, text, sessionID: 'session', messageID: 'message' };
    if (ended) part.time = { start: 1, end: 2 };
    return part;
};
const readPart: ToolPart = {
    type: 'tool', tool: 'read', id: 'read', callID: 'read', sessionID: 'session', messageID: 'step',
    state: { status: 'completed', input: { filePath: '/project/a.ts' }, output: 'code', metadata: {}, time: { start: 1, end: 2 } },
};

const assistant = (id: string, parts: Part[], finish?: AssistantMessage['finish']): ChatMessageEntry => {
    const info: AssistantMessage = {
        id, sessionID: 'session', role: 'assistant', time: { created: 2, completed: finish ? 3 : undefined },
        modelID: 'model', providerID: 'provider', agent: 'build',
        cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, finish,
    };
    return { info, parts };
};

const turnEntry = (messages: ChatMessageEntry[]): TimelineEntry => {
    const turn = projectTurnRecords([
        { info: { id: 'user', sessionID: 'session', role: 'user', time: { created: 1 } }, parts: [textPart('prompt', 'Explain')] },
        ...messages,
    ]).turns[0]!;
    return { kind: 'turn', key: `turn:${turn.turnId}`, turn, isLastTurn: true };
};

const summary: TimelineRowsOptions = { collapsedActivity: false, expandedTurns: new Map(), showReasoningTraces: true };
const collapsed: TimelineRowsOptions = { collapsedActivity: true, expandedTurns: new Map(), showReasoningTraces: true };

test('a Code Mode script occupies one row while all its commands count toward activity', () => {
    const script = { ...readPart, id: 'script', callID: 'outer', tool: 'openchamber_execute' };
    const calls = Array.from({ length: 50 }, (_, i): ToolPart => ({
        ...readPart, id: `part${i}`, callID: `call${i}`, tool: 'openchamber_commands_exec_command',
        state: { status: 'completed', input: { cmd: 'pwd' }, time: { start: 1, end: 2 }, output: '', metadata: { codeModeParent: 'outer' } },
    }));
    const entry = turnEntry([assistant('step', [script, ...calls, textPart('answer', 'Done')], 'stop')]);
    const rows = buildTimelineRows([entry], { ...collapsed, expandedTurns: new Map([['fold:step:script', true]]) }, []);
    const fold = rows.find(row => row.kind === 'turn-fold');
    expect(fold?.children).toHaveLength(1);
    expect(fold?.children[0]?.slice?.to?.partId).toBe('answer');
    expect(fold?.tools.get('shell')).toBe(50);
    expect(fold?.messages.get('step')?.parts).toHaveLength(51);
});

describe('answerChunkCuts', () => {
    test('leaves a short text whole', () => {
        expect(answerChunkCuts(paragraph(1).repeat(10))).toEqual([]);
    });

    test('cuts a long text only where a paragraph starts, into pieces that join back', () => {
        const cuts = answerChunkCuts(longAnswer);
        expect(cuts.length).toBeGreaterThan(1);
        for (const cut of cuts) expect(longAnswer.slice(cut).startsWith('Paragraph ')).toBe(true);
        const pieces = [0, ...cuts].map((start, index) => longAnswer.slice(start, cuts[index]));
        expect(pieces.join('')).toBe(longAnswer);
    });

    test('never starts a piece at a list, a code block or a table', () => {
        const text = Array.from({ length: 40 }, (_, index) => `${paragraph(index)}- item ${index}\n- next\n\n\`\`\`ts\nconst a = ${index};\n\`\`\`\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n`).join('');
        const cuts = answerChunkCuts(text);
        expect(cuts.length).toBeGreaterThan(0);
        for (const cut of cuts) expect(text.slice(cut).startsWith('Paragraph ')).toBe(true);
    });

    test('leaves a text with footnotes or link definitions whole', () => {
        expect(answerChunkCuts(`${longAnswer}[^1]: The note.\n`)).toEqual([]);
        expect(answerChunkCuts(`${longAnswer}[docs]: https://example.com\n`)).toEqual([]);
    });

    test('never cuts inside a display equation that spans a blank line', () => {
        const text = `${'Lorem ipsum dolor sit amet. '.repeat(75)}\n\n\\[\nx\n\ny\n\\]\n\n${'Tail words here. '.repeat(75)}`;
        const cuts = answerChunkCuts(text);
        expect(cuts.length).toBeGreaterThan(0);
        for (const cut of cuts) expect(text.slice(cut).startsWith('Tail ')).toBe(true);
    });
});

describe('buildTimelineRows', () => {
    test('draws a turn as its prompt row and a row per step', () => {
        const rows = buildTimelineRows([turnEntry([
            assistant('step', [readPart, textPart('note', 'Reading')], 'tool-calls'),
            assistant('answer', [textPart('final', 'Done')], 'stop'),
        ])], summary, []);
        expect(rows.map((row) => row.key)).toEqual(['turn:user', 'step:step', 'step:answer']);
        expect(rows.map((row) => row.kind !== 'ungrouped' && row.gapBelow)).toEqual([false, false, true]);
    });

    test('cuts a finished long answer into rows that name their slice', () => {
        const rows = buildTimelineRows([turnEntry([assistant('answer', [textPart('final', longAnswer)], 'stop')])], summary, []);
        const cuts = answerChunkCuts(longAnswer);
        expect(rows.map((row) => row.key)).toEqual([
            'turn:user', 'step:answer', ...cuts.map((cut) => `step:answer:final:${cut}`),
        ]);
        const slices = rows.flatMap((row) => (row.kind === 'turn-message' ? [row.slice] : []));
        expect(slices[0]).toEqual({ to: { partId: 'final', offset: cuts[0] }, index: 0, count: cuts.length + 1 });
        expect(slices.at(-1)).toEqual({ from: { partId: 'final', offset: cuts.at(-1)! }, index: cuts.length, count: cuts.length + 1 });
    });

    test('cuts a step that ran dozens of calls into rows of parts, while it still runs', () => {
        const calls: Part[] = Array.from({ length: 30 }, (_, index) => ({ ...readPart, id: `read-${index}`, callID: `read-${index}` }));
        const rows = buildTimelineRows([turnEntry([assistant('step', calls)])], summary, []);
        expect(rows.map((row) => row.key)).toEqual(['turn:user', 'step:step', 'step:step:read-24:0']);
        expect(rows[1]?.kind === 'turn-message' && rows[1].slice).toEqual({ to: { partId: 'read-24', offset: 0 }, index: 0, count: 2 });
    });

    test('keeps an answer still being written in one row', () => {
        const rows = buildTimelineRows([turnEntry([assistant('answer', [textPart('final', longAnswer, false)])])], summary, []);
        expect(rows.map((row) => row.key)).toEqual(['turn:user', 'step:answer']);
    });

    test('under a closed fold, the steps are the fold row and the answer follows it', () => {
        const entry = turnEntry([
            assistant('step', [readPart], 'tool-calls'),
            assistant('answer', [textPart('final', 'Done')], 'stop'),
        ]);
        const rows = buildTimelineRows([entry], collapsed, []);
        expect(rows.map((row) => row.key)).toEqual(['turn:user', 'activity:user', 'fold:step:read', 'step:answer']);
        const opened = buildTimelineRows([entry], { ...collapsed, expandedTurns: new Map([['fold:step:read', true]]) }, []);
        expect(opened.map((row) => row.key)).toEqual(['turn:user', 'activity:user', 'fold:step:read', 'step:answer']);
        expect(opened[2].kind === 'turn-fold' && opened[2].children.map(row => row.key)).toEqual(['step:step']);
    });

    test('joins calls across records until prose and keeps the next run independent', () => {
        const entry = turnEntry([
            assistant('step', [readPart], 'tool-calls'),
            assistant('next', [{ ...readPart, id: 'second' }, textPart('note', 'Progress'), { ...readPart, id: 'third' }]),
        ]);
        const closed = buildTimelineRows([entry], collapsed, []);
        const folds = closed.filter(row => row.kind === 'turn-fold');
        expect(folds.map(row => row.tools.get('read'))).toEqual([2, 1]);
        const open = buildTimelineRows([entry], { ...collapsed, expandedTurns: new Map([[folds[0].key, true]]) }, closed);
        expect(open.map(row => row.key)).toEqual(['turn:user', 'activity:user', 'fold:step:read', 'step:next:note:0', 'fold:next:third']);
        expect(open[2].kind === 'turn-fold' && open[2].children.map(row => row.key)).toEqual(['step:step', 'step:next']);
    });

    test('one activity disclosure controls both sides of automatic compaction in chronological order', () => {
        const entry = turnEntry([
            assistant('before', [readPart], 'tool-calls'),
            { info: { role: 'compaction', reason: 'auto', status: 'completed', summary: 'Summary', id: 'compact', sessionID: 'session', time: { created: 3 } }, parts: [] },
            assistant('after', [readPart, textPart('note', 'Progress'), { ...readPart, id: 'write' }], 'tool-calls'),
            assistant('answer', [textPart('final', 'Done')], 'stop'),
        ]);
        const rows = buildTimelineRows([entry], collapsed, []);
        expect(rows.map(row => row.key)).toEqual([
            'turn:user', 'activity:user', 'fold:before:read', 'step:compact',
            'fold:after:read', 'step:after:note:0', 'fold:after:write', 'step:answer',
        ]);
        const closed = buildTimelineRows([entry], { ...collapsed, expandedTurns: new Map([['activity:user', false]]) }, rows);
        expect(closed.map(row => row.key)).toEqual(['turn:user', 'activity:user', 'step:answer']);
        expect(buildTimelineRows([entry], collapsed, closed).map(row => row.key)).toEqual(rows.map(row => row.key));
    });

    test('keeps the row objects that did not change', () => {
        const entry = turnEntry([assistant('answer', [textPart('final', 'Done')], 'stop')]);
        const first = buildTimelineRows([entry], summary, []);
        expect(buildTimelineRows([entry], summary, first)).toBe(first);
        const opened = buildTimelineRows([entry], { ...summary, collapsedActivity: true }, first);
        expect(opened[0]).toBe(first[0]);
    });

    test('keeps a long expanded activity in sliced children with the answer outside', () => {
        const calls = Array.from({ length: 480 }, (_, index) => ({ ...readPart, id: `read-${index}`, callID: `read-${index}` }));
        const rows = buildTimelineRows([turnEntry([
            assistant('step', calls, 'tool-calls'), assistant('answer', [textPart('final', 'Done')], 'stop'),
        ])], { ...collapsed, expandedTurns: new Map([['fold:step:read-0', true]]) }, []);
        expect(rows.map(row => row.kind)).toEqual(['turn-head', 'turn-activity', 'turn-fold', 'turn-message']);
        const fold = rows[2];
        expect(fold.kind === 'turn-fold' && fold.children.length).toBe(20);
        expect(fold.kind === 'turn-fold' && fold.children.at(-1)?.slice?.from?.partId).toBe('read-456');
    });

    test('counts actual tools as they arrive under a script without counting the script container', () => {
        const script = { ...readPart, id: 'script', tool: 'openchamber_execute', state: { ...readPart.state, input: { code: 'await tools.openchamber_commands.exec_command({cmd: "pwd"})' } } };
        const pending = buildTimelineRows([turnEntry([assistant('step', [script])])], collapsed, []);
        expect(pending[2].kind === 'turn-fold' && [...pending[2].tools]).toEqual([]);
        const command = { ...readPart, id: 'command', tool: 'openchamber_commands_exec_command' };
        const wait = { ...readPart, id: 'wait', tool: 'openchamber_commands_write_stdin', state: { ...readPart.state, input: { session_id: 'command', chars: '' } } };
        const rows = buildTimelineRows([turnEntry([assistant('step', [script, command, wait, { ...command, id: 'command-2' }])])], collapsed, []);
        expect(rows[2].kind === 'turn-fold' && [...rows[2].tools]).toEqual([['shell', 2], ['wait_command', 1]]);
    });
});
