import React, { act } from 'react';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';
import { OpenCode } from '@opencode/client';
import { createOpenCodeBackend } from '@/lib/opencode/backend';
import { turnDiffClient } from '@/lib/agent/turn-diffs';
import { useFileHistory } from '@/hooks/useFileHistory';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
    const dom = new Window({ url: 'http://localhost' });
    const originals = new Map<string, PropertyDescriptor | undefined>();
    const globals = {
        window: dom, document: dom.document, navigator: dom.navigator, location: dom.location, localStorage: dom.localStorage,
        Element: dom.Element, HTMLElement: dom.HTMLElement, HTMLInputElement: dom.HTMLInputElement, Node: dom.Node,
        customElements: dom.customElements, CSSStyleSheet: dom.CSSStyleSheet,
        Event: dom.Event, CustomEvent: dom.CustomEvent, KeyboardEvent: dom.KeyboardEvent, MouseEvent: dom.MouseEvent,
        MutationObserver: dom.MutationObserver, ResizeObserver: dom.ResizeObserver,
        getComputedStyle: dom.getComputedStyle.bind(dom), requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
        cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom), IS_REACT_ACT_ENVIRONMENT: true,
    };
    for (const [name, value] of Object.entries(globals)) {
        originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
        Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    }
    cleanups.push(async () => {
        await dom.happyDOM.abort();
        for (const [name, value] of originals) {
            if (value) Object.defineProperty(globalThis, name, value);
            else Reflect.deleteProperty(globalThis, name);
        }
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async () => Response.json({ projects: [{ directory: '/repo', isGitRepository: false }], isGitRepository: false, files: [], remotes: [], all: [], branches: {}, current: null }), originalFetch);
    cleanups.push(() => { globalThis.fetch = originalFetch; });
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('@/lib/i18n');
    const { RuntimeAPIContext } = await import('@/contexts/runtimeAPIContext');
    const { createWebAPIs } = await import('../../../../web/src/api/index');
    const { SyncProvider } = await import('@/sync/sync-context');
    const { useSessionUIStore } = await import('@/sync/session-ui-store');
    const { useUIStore } = await import('@/stores/useUIStore');
    const apis = createWebAPIs();
    const sdk = OpenCode.make({ baseUrl: 'http://opencode.test', fetch: async () => Response.json([]) });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    cleanups.push(() => act(async () => root.unmount()));
    const render = (children: React.ReactNode, request?: () => void) => act(async () => {
        request?.();
        root.render(<SyncProvider backend={createOpenCodeBackend(sdk)} directory="/repo"><I18nProvider><RuntimeAPIContext.Provider value={apis}>{children}</RuntimeAPIContext.Provider></I18nProvider></SyncProvider>);
    });
    const frame = () => act(async () => { await new Promise<void>(resolve => dom.requestAnimationFrame(() => resolve())); });
    useUIStore.setState({ pendingTurnDiffFile: null, pendingDiffFile: null, pendingDiffScope: null, diffFileListMode: 'flat' });
    useSessionUIStore.setState({ currentSessionId: 'main', currentSessionDirectory: '/repo' });
    const entry = { entryID: 'add', file: 'probe.txt', status: 'added' as const, additions: 1, deletions: 0 };
    const readCalls: Array<Parameters<typeof turnDiffClient.read>> = [];
    const bodyCalls: Array<Parameters<typeof turnDiffClient.entry>> = [];
    let failBody = false;
    const read = spyOn(turnDiffClient, 'read').mockImplementation(async (sessionID, turnID, directory) => {
        readCalls.push([sessionID, turnID, directory]);
        return { version: 2, sequence: 1, revision: 1, sessionID, turnID, entries: [entry] };
    });
    const body = spyOn(turnDiffClient, 'entry').mockImplementation(async (...input) => {
        bodyCalls.push(input);
        if (failBody) { failBody = false; throw new Error('Read failed'); }
        return { ...entry, patch: 'diff --git a/probe.txt b/probe.txt\nBinary files /dev/null and b/probe.txt differ\n' };
    });
    cleanups.push(() => { read.mockRestore(); body.mockRestore(); });
    return { render, frame, container, readCalls, bodyCalls, failBody: () => { failBody = true; }, ui: useUIStore };
}

for (const mode of ['wide', 'narrow']) test(`${mode} desktop preserves the source history when navigating from another diff scope`, async () => {
    const f = await fixture();
    const { DiffView } = await import('./DiffView');
    await f.render(<DiffView diffScope={mode === 'wide' ? 'working' : 'all'} />);
    await f.render(<DiffView diffScope={mode === 'wide' ? 'turn' : 'all'} />, () => {
        f.ui.getState().setPendingTurnDiffFile({ sessionId: 'source', turnId: 'source-turn', directory: '/repo', file: 'probe.txt', entryID: 'add' });
        if (mode === 'narrow') f.ui.getState().navigateToDiff('probe.txt', false, 'turn');
    });
    await f.frame();
    expect(f.bodyCalls.some(call => call.join(':') === 'source:source-turn:add:/repo')).toBe(true);
    expect(f.ui.getState().pendingTurnDiffFile).toBeNull();
    expect(f.container.textContent).toContain('probe.txt');
});

test('a history body can be retried through the entry error action', async () => {
    const f = await fixture();
    const { DiffView } = await import('./DiffView');
    await f.render(<DiffView diffScope="working" />);
    f.failBody();
    await f.render(<DiffView diffScope="turn" />, () => f.ui.getState().setPendingTurnDiffFile({ sessionId: 'source', turnId: 'source-turn', directory: '/repo', file: 'probe.txt', entryID: 'add' }));
    await f.frame();
    const retry = [...f.container.querySelectorAll('button')].find(button => button.textContent === 'Retry');
    expect(retry).toBeDefined();
    await act(async () => retry?.click());
    await f.frame();
    expect(f.bodyCalls.length).toBe(2);
    expect(f.container.textContent).not.toContain('Failed to load diff');
});

test('an empty conversation has no last-turn file history', async () => {
    const f = await fixture();
    const { useTurnFileDiffs } = await import('./useTurnFileDiffs');
    const Probe = () => {
        const history = useTurnFileDiffs('empty', '/repo', { enabled: true });
        return <span>{JSON.stringify({ count: history.count, loaded: history.loaded, error: history.error })}</span>;
    };
    await f.render(<Probe />);
    expect(f.container.textContent).toBe(JSON.stringify({ count: 0, loaded: true, error: null }));
    expect(f.readCalls).toEqual([]);
});

test('equal history references do not repeat summary reads', async () => {
    const f = await fixture();
    const none = new Set<string>();
    const Probe = ({ references }: { references: Array<{ turnID: string; revision: number }> }) => {
        const history = useFileHistory('source', '/repo', references, true, none);
        return <span>{history.count}</span>;
    };
    await f.render(<Probe references={[{ turnID: 'source-turn', revision: 1 }]} />);
    await f.render(<Probe references={[{ turnID: 'source-turn', revision: 1 }]} />);
    expect(f.readCalls.length).toBe(1);
    await f.render(<Probe references={[{ turnID: 'source-turn', revision: 2 }]} />);
    expect(f.readCalls.length).toBe(2);
});
