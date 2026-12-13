import { createOpenCodeBackend } from "@/lib/opencode/backend"
import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import { plugin } from 'bun';
import { pathToFileURL } from 'node:url';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import { OpenCode } from '@opencode/client';
import type { Part, AssistantMessage } from '@/lib/opencode/model';
import { I18nProvider, useI18nStore } from '@/lib/i18n';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { ThemeSystemContext, type ThemeContextValue } from '@/contexts/theme-system-context';
import { getDefaultTheme } from '@/lib/theme/themes';
import type { RuntimeAPIs } from '@/lib/api/types';
import { SyncProvider } from '@/sync/sync-context';
import { useUIStore } from '@/stores/useUIStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { projectTurnRecords } from '../lib/turns/projectTurnRecords';
import type { ChatMessageEntry, TurnChangedFile, TurnRecord } from '../lib/turns/types';
import { buildTimelineRows } from '../lib/turns/timelineRows';
import { MessageSliceContext } from '../message/messageSliceContext';
import { onRowExpand } from '../lib/scroll/timelineScrollIntent';
import { ChatColumnSessionContext } from '../chatColumnSession';
import { TimelineRowContext } from '../timeline/timelineRowContext';
import { createLiveTailStore } from '../timeline/liveTailStore';
import { turnDiffClient } from '@/lib/agent/turn-diffs';

plugin({
    name: 'live-activity-provider-logos',
    setup(build) {
        // Expand Vite's eager asset glob into the same real file URL map for
        // Bun. This is a loader transform, not a replacement of the logo hook.
        build.onLoad({ filter: /useProviderLogo\.ts$/ }, ({ path }) => {
            const folder = resolve(dirname(path), '../assets/provider-logos');
            const logos = Object.fromEntries(readdirSync(folder).filter((name) => name.endsWith('.svg'))
                .map((name) => [`../assets/provider-logos/${name}`, pathToFileURL(resolve(folder, name)).href]));
            const contents = readFileSync(path, 'utf8').replace(/import\.meta\.glob<string>\([\s\S]*?\);/, `${JSON.stringify(logos)};`);
            return { contents, loader: 'ts' };
        });
    },
});

// Loaded after the plugin: its imports reach the logo glob that Bun cannot
// expand on its own.
const { ActivityGroup, TurnActivityHeader } = await import('./LiveTurnActivity');

const unavailable = (): never => { throw new Error('Activity rendering must not call runtime APIs'); };
const runtimeApis: RuntimeAPIs = {
    runtime: { platform: 'web', isDesktop: false, isVSCode: false },
    get terminal() { return unavailable(); },
    get git() { return unavailable(); },
    get sourceControl() { return unavailable(); },
    get files() { return unavailable(); },
    get settings() { return unavailable(); },
    get permissions() { return unavailable(); },
    get notifications() { return unavailable(); },
};
const unexpectedThemeChange = (): never => { throw new Error('Rendering must not change the theme'); };
const theme = getDefaultTheme(true);
const themeContext: ThemeContextValue = {
    currentTheme: theme, availableThemes: [theme], customThemeIds: [], customThemesLoading: false,
    setTheme: unexpectedThemeChange, reloadCustomThemes: unexpectedThemeChange, importTheme: unexpectedThemeChange,
    deleteImportedTheme: unexpectedThemeChange, isSystemPreference: false, setSystemPreference: unexpectedThemeChange,
    themeMode: 'dark', setThemeMode: unexpectedThemeChange, lightThemeId: getDefaultTheme(false).metadata.id,
    darkThemeId: theme.metadata.id, setLightThemePreference: unexpectedThemeChange, setDarkThemePreference: unexpectedThemeChange,
};
const sdk = OpenCode.make({ baseUrl: 'http://localhost', fetch: async () => new Response('[]', { headers: { 'Content-Type': 'application/json' } }) });
const changedFilesToggle = () => document.querySelector<HTMLButtonElement>('[data-turn-file-changes] button[aria-expanded]');
let MessageBody: typeof import('../message/MessageBody').default;
let TimelineRow: typeof import('../timeline/TimelineRow').TimelineRow;

function assistant(id: string, parts: Part[], finish?: AssistantMessage['finish'], completedAt = 3): ChatMessageEntry {
    const info: AssistantMessage = {
        id, sessionID: 'session', role: 'assistant', time: { created: 2, completed: finish ? completedAt : undefined },
        modelID: 'model', providerID: 'provider', agent: 'build',
        cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, finish,
    };
    return { info, parts };
}
function text(id: string, content: string): Part {
    return { type: 'text', id, text: content, sessionID: 'session', messageID: 'message' };
}
const readPart: Part = {
    type: 'tool', tool: 'read', id: 'read', callID: 'read', sessionID: 'session', messageID: 'progress',
    state: { status: 'completed', input: { filePath: '/project/source.ts' }, output: 'code', metadata: {}, time: { start: 1, end: 2 } },
};
function turn(messages: ChatMessageEntry[], startedAt = 1): TurnRecord {
    return projectTurnRecords([{
        info: { id: 'user', sessionID: 'session', role: 'user', time: { created: startedAt } },
        parts: [text('request', 'Request')],
    }, ...messages], { showTurnChangedFiles: true }).turns[0];
}

function Harness({ record, working = false, retired = false, changedFiles, isLatestTurn = true, onCopyMessage, onCopyTurn }: {
    record: TurnRecord;
    working?: boolean;
    retired?: boolean;
    changedFiles?: TurnChangedFile[];
    isLatestTurn?: boolean;
    onCopyMessage?: (messageId: string) => boolean;
    onCopyTurn?: () => Promise<boolean>;
}) {
    const [expanded, setExpanded] = React.useState(new Map<string, boolean>());
    const projected = changedFiles ? { ...record, changedFiles, hasFileChanges: changedFiles.length > 0 } : record;
    const rows = buildTimelineRows([{ kind: 'turn', key: 'turn', turn: projected, isLastTurn: isLatestTurn, hasLaterAssistant: retired }], {
        collapsedActivity: true, expandedTurns: expanded, showReasoningTraces: true,
    }, []);
    const renderMessage = (message: ChatMessageEntry) => (
        <div key={message.info.id} data-fixture-message={message.info.id}>
            <MessageBody
                messageId={message.info.id} parts={message.parts} isUser={false}
                isMessageCompleted={message.info.role === 'assistant' && Boolean(message.info.finish)}
                messageFinish={message.info.role === 'assistant' ? message.info.finish : undefined}
                messageCreatedAt={message.info.time.created}
                messageCompletedAt={message.info.role === 'assistant' ? message.info.time.completed : undefined}
                isMobile={false} copiedCode={null} onCopyCode={() => undefined} expandedTools={new Set()}
                onToggleTool={() => undefined} onShowPopup={() => undefined} streamPhase="completed" allowAnimation={false}
                hasTextContent={message.parts.some((part) => part.type === 'text')} showReasoningTraces
                onCopyMessage={onCopyMessage ? () => onCopyMessage(message.info.id) : undefined}
                onCopyTurn={message === record.assistantMessages.at(-1) ? onCopyTurn : undefined}
                turnGroupingContext={{
                    turnId: 'user', isFirstAssistantInTurn: message === record.assistantMessages[0],
                    isLastAssistantInTurn: message === record.assistantMessages.at(-1),
                    isLatestTurn, isWorking: working, hasTools: record.hasTools, hasReasoning: record.hasReasoning,
                    userMessageCreatedAt: record.userMessage.info.time.created,
                }}
            />
        </div>
    );
    return <RuntimeAPIContext.Provider value={runtimeApis}>
        <ThemeSystemContext.Provider value={themeContext}>
            <SyncProvider backend={createOpenCodeBackend(sdk)} directory="/project">
                <I18nProvider>
                    {rows.map(row => {
                        if (row.kind === 'turn-files') return <TimelineRowContext.Provider key={row.key} value={{
                            sessionIsWorking: working, streamingTailKey: null, liveTail: createLiveTailStore(),
                            activeStreamingMessageId: null, activeStreamingPhase: null, onToggleTurnActivity: () => {},
                            shouldAnimateUserMessage: () => false, onUserAnimationConsumed: () => {},
                        }}><TimelineRow row={row} /></TimelineRowContext.Provider>;
                        if (row.kind === 'turn-activity') return <TurnActivityHeader key={row.key} turn={record} working={working} expanded={row.expanded} onToggle={() => setExpanded(new Map(expanded).set(row.key, !row.expanded))} />;
                        if (row.kind === 'turn-fold') return <React.Fragment key={row.key}>
                            <ActivityGroup row={row} onToggle={(key, value) => setExpanded(new Map(expanded).set(key, value))} />
                            {row.children.map(child => <MessageSliceContext.Provider key={child.key} value={child.slice}>
                                {renderMessage(record.assistantMessages.find(item => item.info.id === child.messageId)!)}
                            </MessageSliceContext.Provider>)}
                        </React.Fragment>;
                        if (row.kind !== 'turn-message') return null;
                        const message = record.assistantMessages.find(item => item.info.id === row.messageId)!;
                        return <MessageSliceContext.Provider key={row.key} value={row.slice}>{renderMessage(message)}</MessageSliceContext.Provider>;
                    })}
                </I18nProvider>
            </SyncProvider>
        </ThemeSystemContext.Provider>
    </RuntimeAPIContext.Provider>;
}

// The first test pays for loading the real message body and for its first
// render. Under the full parallel suite that crossed the 5 second default on
// Windows; later tests take well under a second.
setDefaultTimeout(30_000);

describe('live Activity with the real message body', () => {
    let root: Root;
    let container: HTMLDivElement;
    let restore: () => void;
    beforeEach(async () => {
        const win = new Window({ url: 'http://localhost', settings: { device: { prefersReducedMotion: 'reduce' } } });
        const globals = {
            window: win, document: win.document, Event: win.Event, CustomEvent: win.CustomEvent, navigator: win.navigator, localStorage: win.localStorage,
            customElements: win.customElements,
            Node: win.Node, NodeList: win.NodeList, Element: win.Element, HTMLElement: win.HTMLElement, SVGElement: win.SVGElement,
            HTMLAnchorElement: win.HTMLAnchorElement,
            MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
            requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
            getComputedStyle: win.getComputedStyle.bind(win), IS_REACT_ACT_ENVIRONMENT: true,
        };
        const previous = Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
        for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
        // Reduced motion makes the disclosure lifecycle deterministic without
        // replacing the real component or animation module.
        restore = () => {
            for (const [name, descriptor] of previous) {
                if (descriptor) Object.defineProperty(globalThis, name, descriptor);
                else Reflect.deleteProperty(globalThis, name);
            }
        };
        container = document.createElement('div');
        document.body.append(container);
        root = createRoot(container);
        useUIStore.setState({ collapsibleThinkingBlocks: false, showSplitAssistantMessageActions: false });
        useDirectoryStore.setState({ currentDirectory: '/project' });
        useI18nStore.getState().setLocale('en');
        MessageBody = (await import('../message/MessageBody')).default;
        TimelineRow = (await import('../timeline/TimelineRow')).TimelineRow;
    });
    afterEach(async () => {
        await act(async () => root.unmount());
        
        restore();
    });

    test('shows Chinese names for real script tools while the script itself has no count', async () => {
        useI18nStore.getState().setLocale('zh-CN');
        const script: Part = { ...readPart, id: 'script', tool: 'openchamber_execute' };
        await act(async () => root.render(<Harness record={turn([assistant('tools', [script])])} />));
        const group = container.querySelector('[data-activity-group]')!;
        expect(group.textContent).toBe('活动');
        const command: Part = { ...readPart, id: 'command', tool: 'openchamber_commands_exec_command' };
        const wait: Part = { ...readPart, id: 'wait', tool: 'openchamber_commands_write_stdin', state: { ...readPart.state, input: { chars: '' } } };
        await act(async () => root.render(<Harness record={turn([assistant('tools', [script, command, wait, { ...command, id: 'command-2' }])])} />));
        expect(group.textContent).toContain('运行命令 ×2');
        expect(group.textContent).toContain('等待命令');
        expect(/Script|Openchamber|stdin/i.test(group.textContent ?? '')).toBe(false);
    });

    test('names running application actions without success wording or internal action identifiers', async () => {
        useI18nStore.getState().setLocale('zh-CN');
        const tool: Part = { ...readPart, tool: 'openchamber_control', state: { status: 'running', input: { action: 'session.create', parameters: { title: '检查布局' } }, time: { start: 2 } } };
        await act(async () => root.render(<Harness record={turn([assistant('creating', [tool])])} working />));
        const header = container.querySelector('[data-turn-activity]')!;
        expect(header.textContent).toContain('创建会话');
        expect(header.textContent).toContain('检查布局');
        expect(/session\.create|已|创建了/.test(header.textContent ?? '')).toBe(false);
    });

    test('streams prose between independently collapsible tool runs and keeps it mounted at completion', async () => {
        const startedAt = Date.now() - 82_000;
        const input = { cmd: 'bun run build', description: 'build and install the APK' };
        const command: Part = {
            ...readPart, id: 'second', callID: 'second', tool: 'openchamber_commands_exec_command',
            state: { status: 'running', input, time: { start: startedAt + 1_000 } },
        };
        const progress = text('first', 'First update');
        const answer = text('last', 'Final answer');
        await act(async () => root.render(<Harness record={turn([assistant('reply', [readPart, progress, command, answer])], startedAt)} working />));
        const buttons = container.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]');
        expect(buttons.length).toBe(2);
        const answers = () => [...container.querySelectorAll('[data-message-text-export-source]')];
        const header = container.querySelector<HTMLButtonElement>('[data-turn-activity]')!;
        expect(header.textContent).toContain('Running build and install the APK');
        expect(header.textContent).toContain('1m');
        const original = answers();
        await act(async () => header.click());
        expect(answers()).toEqual([original[1]]);
        expect(container.querySelector('[data-activity-group]')).toBeNull();
        await act(async () => header.click());
        expect(original.map(el => el.textContent)).toEqual(['First update', 'Final answer']);
        const reopened = container.querySelectorAll<HTMLButtonElement>('[data-activity-group]');
        await act(async () => reopened[0].click());
        expect(reopened[0].getAttribute('aria-expanded')).toBe('true');
        expect(reopened[1].getAttribute('aria-expanded')).toBe('false');
        const earlier = assistant('earlier', [], 'tool-calls', startedAt + 1_000);
        const waiting = turn([earlier, assistant('reply', [readPart, progress, command, answer])], startedAt);
        await act(async () => root.render(<Harness record={waiting} />));
        expect(header.textContent).toBe('Activity');
        const settled: Part = { ...command, state: { status: 'completed', input, output: 'OK', time: { start: startedAt + 1_000, end: startedAt + 11_000 } } };
        const completed = assistant('reply', [readPart, progress, settled, answer], 'stop', startedAt + 12_000);
        await act(async () => root.render(<Harness record={turn([completed], startedAt)} />));
        expect(header.textContent).toBe('Worked for 12s');
        expect(answers()[0].textContent).toBe('First update');
        expect(answers()[1]).toBe(original[1]);
    });

    test('draws a page the agent showed above the answer, outside the folded Activity', async () => {
        const pagePart = (id: string, messageID: string, ok: boolean): Part => ({
            type: 'tool', tool: 'openchamber_render', id, callID: id, sessionID: 'session', messageID,
            state: {
                status: 'completed', input: { action: 'render.page', parameters: { html: '<p>chart</p>', title: `Page ${id}` } },
                output: '{}', metadata: { openchamber: { ok } }, time: { start: 1, end: 2 },
            },
        });
        const progress = assistant('progress', [text('progress-text', 'Drawing'), readPart, pagePart('early', 'progress', true), pagePart('refused', 'progress', false)], 'tool-calls');
        const final = assistant('final', [pagePart('late', 'final', true), text('final-text', 'Here it is')], 'stop');
        await act(async () => root.render(<Harness record={turn([progress, final])} />));
        const frames = () => [...container.querySelectorAll('iframe')].map((frame) => frame.getAttribute('title'));
        expect(frames()).toEqual(['Page early', 'Page late']);
        const finalRows = container.querySelectorAll('[data-fixture-message="final"]');
        expect(finalRows[0]?.querySelectorAll('iframe')).toHaveLength(1);
        expect(finalRows[1]?.textContent).toContain('Here it is');
        expect(container.querySelector('iframe')?.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
        // Opening Activity shows the steps without drawing the pages a second time.
        await act(async () => container.querySelector<HTMLButtonElement>('button[data-activity-group]')?.click());
        expect(container.textContent).toContain('Drawing');
        expect(frames()).toEqual(['Page early', 'Page late']);
    });

    test('keeps a page in view in a turn that ended without an answer', async () => {
        const page: Part = {
            type: 'tool', tool: 'openchamber_render', id: 'page', callID: 'page', sessionID: 'session', messageID: 'progress',
            state: {
                status: 'completed', input: { action: 'render.page', html: '<p>chart</p>', title: 'Drawn page' },
                output: '{}', metadata: { openchamber: { ok: true } }, time: { start: 1, end: 2 },
            },
        };
        const record = turn([assistant('progress', [text('progress-text', 'Still working'), readPart, page], 'tool-calls')]);
        await act(async () => root.render(<Harness record={record} retired />));
        // The steps fold away; the page stays below the fold, drawn once.
        expect(container.textContent).toContain('Still working');
        expect([...container.querySelectorAll('iframe')].map((frame) => frame.getAttribute('title'))).toEqual(['Drawn page']);
        await act(async () => container.querySelector<HTMLButtonElement>('button[data-activity-group]')?.click());
        expect(container.textContent).toContain('Still working');
        expect(container.querySelectorAll('iframe')).toHaveLength(1);
    });

    test('draws what the agent does after a page below it while the turn works', async () => {
        const page: Part = {
            type: 'tool', tool: 'openchamber_render', id: 'page', callID: 'page', sessionID: 'session', messageID: 'asked',
            state: {
                status: 'completed', input: { action: 'render.page', html: '<p>pick</p>', title: 'Pick a layout', awaitAnswer: true },
                output: '{}', metadata: { openchamber: { ok: true, answer: { answered: true, summary: 'B', data: null } } }, time: { start: 1, end: 2 },
            },
        };
        const before = assistant('before', [text('before-text', 'Looking around'), readPart], 'tool-calls');
        const asked = assistant('asked', [page], 'tool-calls');
        // The reply is still being written: not yet marked final.
        const writing = assistant('writing', [text('writing-text', 'Building layout B')], undefined);
        await act(async () => root.render(<Harness record={turn([before, asked, writing])} />));

        const html = container.innerHTML;
        expect(html.indexOf('title="Pick a layout"')).toBeGreaterThan(-1);
        expect(html.indexOf('Building layout B')).toBeGreaterThan(html.indexOf('title="Pick a layout"'));
        expect(html.indexOf('Looking around')).toBeLessThan(html.indexOf('title="Pick a layout"'));
        expect(container.querySelectorAll('iframe')).toHaveLength(1);
        await act(async () => container.querySelector<HTMLButtonElement>('button[data-activity-group]')?.click());
        expect(container.textContent).toContain('Looking around');
        expect(container.textContent).toContain('Building layout B');
    });

    test('keeps a page that waits for the user\'s answer in view while its call runs', async () => {
        const page: Part = {
            type: 'tool', tool: 'openchamber_render', id: 'page', callID: 'page', sessionID: 'session', messageID: 'progress',
            state: {
                status: 'running', input: { action: 'render.page', html: '<p>pick</p>', title: 'Pick a layout', awaitAnswer: true },
                time: { start: 1 },
            },
        };
        const record = turn([assistant('progress', [text('progress-text', 'Asking'), readPart, page], 'tool-calls')]);
        await act(async () => root.render(<Harness record={record} retired />));
        expect(container.textContent).toContain('Asking');
        expect([...container.querySelectorAll('iframe')].map((frame) => frame.getAttribute('title'))).toEqual(['Pick a layout']);
        expect(container.querySelector('[data-html-render-status="waiting"]')).not.toBeNull();
    });

    test('keeps thinking in the final message inside Activity, not outside with the answer', async () => {
        const thinking: Part = { type: 'reasoning', id: 'thinking', messageID: 'final', sessionID: 'session', text: 'Private reasoning content', time: { start: 1, end: 2 } };
        const final = assistant('final', [thinking, text('final-text', 'Public answer')], 'stop');
        await act(async () => root.render(<Harness record={turn([final])} />));
        expect(container.textContent).toContain('Public answer');
        expect(container.textContent).not.toContain('Private reasoning content');
        await act(async () => container.querySelector<HTMLButtonElement>('button[data-activity-group]')?.click());
        expect(container.textContent).toContain('Private reasoning content');
        expect(container.textContent).toContain('Public answer');
    });

    test('the answer copies the whole turn while each earlier step copies only itself', async () => {
        useUIStore.setState({ showSplitAssistantMessageActions: true });
        const copiedMessages: string[] = [];
        let copiedTurns = 0;
        const progress = assistant('progress', [text('progress-text', 'Checking the source'), readPart], 'tool-calls');
        const final = assistant('final', [text('final-text', 'The final answer')], 'stop');
        await act(async () => root.render(<Harness record={turn([progress, final])}
            onCopyMessage={(messageId) => { copiedMessages.push(messageId); return true; }}
            onCopyTurn={async () => { copiedTurns += 1; return true; }} />));
        await act(async () => container.querySelector<HTMLButtonElement>('button[data-activity-group]')?.click());

        const copyButton = (messageId: string) => container.querySelector<HTMLButtonElement>(
            `[data-fixture-message="${messageId}"] button[aria-label="Copy message text"]`,
        );
        await act(async () => copyButton('final')?.click());
        expect(copiedTurns).toBe(1);
        expect(copiedMessages).toEqual([]);

        await act(async () => copyButton('progress')?.click());
        expect(copiedTurns).toBe(1);
        expect(copiedMessages).toEqual(['progress']);
    });

    test('keeps file statistics visible when expanded and uses an ASCII minus', async () => {
        const edit: Part = {
            type: 'tool', tool: 'edit', id: 'edit', callID: 'edit', sessionID: 'session', messageID: 'progress',
            state: { status: 'completed', input: { filePath: '/project/source.ts' }, output: '',
                metadata: { diff: '@@ -1,1 +1,2 @@\n-old\n+new\n+added' }, time: { start: 1, end: 2 } },
        };
        await act(async () => root.render(<Harness record={turn([
            assistant('progress', [edit], 'tool-calls'),
            assistant('final', [text('answer', 'Done')], 'stop'),
        ])} />));
        const header = container.querySelector<HTMLButtonElement>('button[data-activity-group]');
        expect(header?.textContent).toContain('Changed 1 file');
        expect(header?.textContent).toContain('+2 −1');
        await act(async () => header?.click());
        expect(header?.textContent).toContain('Changed 1 file');
        expect(header?.textContent).toContain('+2 −1');
    });

    test('shows the completion time beside duration and waits for a recorded completion', async () => {
        useUIStore.setState({ timeFormatPreference: '24h' });
        const ended = new Date();
        ended.setHours(14, 35, 0, 0);
        const final = assistant('final', [text('answer', 'Done')], 'stop', ended.getTime());
        await act(async () => root.render(<Harness record={turn([final], ended.getTime() - 90_000)} />));
        const footer = () => container.querySelector('[data-message-footer] .message-footer__facts');
        expect(footer()?.textContent).toContain('1m 30s');
        expect(footer()?.querySelector('[data-fact-priority="2"]')?.textContent).toContain('14:35');
        const waiting = { ...final, info: { ...final.info, time: { created: ended.getTime() - 90_000 } } };
        await act(async () => root.render(<Harness record={turn([waiting])} />));
        expect(footer()).not.toBeNull();
        expect(footer()?.querySelector('[data-fact-priority="2"]')).toBeNull();
    });

    test('shows three file rows in the changes card and reveals the remainder at the threshold', async () => {
        const record = turn([assistant('final', [text('answer', 'Done')], 'stop')]);
        for (const count of [0, 1, 3, 4, 5, 100]) {
            const files = Array.from({ length: count }, (_, index) => ({ file: `src/file-${index}.ts`, additions: 1, deletions: 0 }));
            await act(async () => root.render(<Harness record={record} changedFiles={files} />));
            expect(container.querySelectorAll('button[aria-label^="Open src/file-"]')).toHaveLength(Math.min(count, 3));
            const toggle = changedFilesToggle();
            if (count <= 3) {
                expect(toggle).toBeNull();
            } else {
                expect(toggle?.textContent).toBe(`Show ${count - 3} more files`);
                expect(toggle?.getAttribute('aria-label')).toBe(`Show ${count - 3} more files`);
                expect(toggle?.getAttribute('aria-expanded')).toBe('false');
                expect(container.textContent).not.toContain('file-3.ts');
            }
        }
    });

    test('reveals the rest in source order, keeps them through updates and locale changes, then hides them with focus intact', async () => {
        const record = turn([assistant('final', [text('answer', 'Done')], 'stop')]);
        const files = Array.from({ length: 100 }, (_, index) => ({ file: `src/file-${index}.ts`, additions: 1, deletions: 0 }));
        const anchors: Array<{ key: string | undefined; count: number }> = [];
        const stop = onRowExpand(container, key => anchors.push({ key, count: container.querySelectorAll('button[title^="src/file-"]').length }));
        await act(async () => root.render(<Harness record={record} changedFiles={files} />));
        const toggle = changedFilesToggle();
        if (!toggle) throw new Error('Missing changed-file toggle');
        toggle.focus();
        await act(async () => toggle.click());
        expect(anchors).toEqual([{ key: 'files:user', count: 3 }]);
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        expect(toggle.getAttribute('aria-label')).toBe('Show fewer files');
        expect(Array.from(container.querySelectorAll('button[aria-label^="Open src/file-"]'), (button) => button.getAttribute('title')))
            .toEqual(files.map((file) => file.file));
        expect(toggle.previousElementSibling?.getAttribute('title')).toBe('src/file-99.ts');
        await act(async () => root.render(<Harness record={record} changedFiles={[...files]} />));
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        await act(async () => {
            useI18nStore.getState().setLocale('uk');
            await import('@/lib/i18n/messages/uk');
        });
        expect(toggle.getAttribute('aria-label')).toBe('Показати менше файлів');
        await act(async () => toggle.click());
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(toggle.textContent).toBe('Показати ще файлів: 97');
        expect(toggle.getAttribute('aria-label')).toBe('Показати ще файлів: 97');
        expect(document.activeElement).toBe(toggle);
        expect(container.textContent).not.toContain('file-4.ts');
        expect(container.querySelectorAll('button[aria-label^="Відкрити src/file-"]')).toHaveLength(3);
        expect(anchors).toHaveLength(1);
        stop();
    });

    test('file rows stay interactive and the card total stays absent when counts are unknown', async () => {
        const record = turn([assistant('final', [text('answer', 'Done')], 'stop')]);
        await act(async () => root.render(<Harness record={record} changedFiles={[
            { file: 'src/a.ts' },
            { file: 'src/b.ts', additions: 1, deletions: 2 },
            { file: 'src/c.ts', additions: 1, deletions: 0 },
        ]} />));
        expect(container.querySelector('button[aria-label="Open src/a.ts"]')?.textContent).toBe('src/a.ts');
        expect(container.querySelector('button[aria-label="Open src/b.ts"]')?.textContent).toBe('src/b.ts+1 −2');
        expect(container.querySelector('button[aria-label="Open src/c.ts"]') !== null).toBe(true);
        expect(container.querySelector('button[aria-label="Open src/c.ts"]')?.textContent).toBe('src/c.ts+1 −0');
        expect(container.querySelector('[data-turn-file-changes]')?.firstElementChild?.textContent).not.toContain('+');
    });

    test('one card follows recorded edits across assistant steps and offers undo only after idle', async () => {
        let revision = 1;
        let working = true;
        const read = spyOn(turnDiffClient, 'read').mockImplementation(async (sessionID, turnID) => ({
            version: 2, sequence: 1, revision, sessionID, turnID, action: working ? undefined : 'undo',
            entries: Array.from({ length: 3 + revision }, (_, index) => ({
                entryID: String(index), status: 'modified' as const, file: `file-${index}.ts`, additions: revision, deletions: 0,
            })),
        }));
        const render = async (messageId: string) => {
            const edit: Part = { ...readPart, tool: 'edit', state: { status: 'completed', input: {}, output: '',
                metadata: { openchamberTurnDiff: { turnID: 'user', revision } }, time: { start: 1, end: 2 } } };
            const messages = [assistant('tools', [edit], 'tool-calls')];
            if (messageId) messages.push(assistant(messageId, [text('answer', 'Done')], working ? undefined : 'stop'));
            await act(async () => root.render(<ChatColumnSessionContext.Provider value={{ sessionId: 'session', directory: '/project' }}>
                <Harness record={turn(messages)} working={working} />
            </ChatColumnSessionContext.Provider>));
        };
        try {
            await render('');
            expect(container.querySelectorAll('[data-turn-file-changes]')).toHaveLength(1);
            expect(container.textContent).not.toContain('Undo');
            await act(async () => changedFilesToggle()!.click());
            await act(async () => container.querySelector<HTMLButtonElement>('[data-turn-activity]')!.click());
            await render('reply');
            expect(read).toHaveBeenCalledTimes(1);
            revision++;
            await render('reply');
            expect(container.textContent).toContain('file-4.ts');
            expect(container.querySelector('[data-turn-file-changes]')?.textContent).toContain('+10');
            expect(container.textContent).not.toContain('Undo');
            working = false;
            await render('reply');
            expect(read).toHaveBeenCalledTimes(3);
            expect(container.querySelectorAll('[data-turn-file-changes]')).toHaveLength(1);
            expect(container.textContent).toContain('file-4.ts');
            expect(container.textContent).toContain('Undo');
        } finally {
            read.mockRestore();
        }
    });

    test('opens historical file rows', async () => {
        const files = Array.from({ length: 5 }, (_, index) => ({ file: `src/file-${index}.ts`, additions: 1, deletions: 0 }));
        const final = assistant('final', [text('answer', 'Done')], 'stop');
        await act(async () => root.render(<Harness record={turn([final])} changedFiles={files} isLatestTurn={false} />));
        expect(container.textContent).toContain('file-0.ts');
        await act(async () => changedFilesToggle()?.click());
        expect(container.textContent).toContain('file-4.ts');
        expect(container.querySelectorAll('button[aria-label^="Open src/file-"]')).toHaveLength(5);
        const viewChanges = [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'View changes');
        await act(async () => viewChanges?.click());
        expect(useUIStore.getState().pendingTurnDiffFile).toMatchObject({ turnId: 'user', overview: true });
        await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Open src/file-4.ts"]')?.click());
        expect(useUIStore.getState().pendingTurnDiffFile).toMatchObject({ file: 'src/file-4.ts', overview: false });
    });
});
