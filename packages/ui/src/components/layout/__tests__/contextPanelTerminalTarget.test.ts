import { createOpenCodeBackend } from "@/lib/opencode/backend"
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import { I18nProvider } from '@/lib/i18n';
import { useUIStore } from '@/stores/useUIStore';
import { setZoneBody, useZoneHostsStore } from '../zoneHosts';
import { ThemeSystemContext, type ThemeContextValue } from '@/contexts/theme-system-context';
import { getDefaultTheme } from '@/lib/theme/themes';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { useTerminalStore } from '@/stores/useTerminalStore';
import { EditorView } from '@codemirror/view';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { getSyncChildStores } from '@/sync/sync-refs';
import { useInputStore } from '@/sync/input-store';
import { configureRuntimeUrlResolver, getRuntimeUrlResolver, setRuntimeUrlResolver } from '@/lib/runtime-url';
import { opencodeClient } from '@/lib/opencode/client';

let dom: Window;
let root: Root;
let observedDirectories: string[];
let restoreCapture: () => void;
let restoreFetch: () => void;
let restoreRuntime: () => void;
const originals = new Map<string, PropertyDescriptor | undefined>();
beforeEach(async () => {
  const resolver = getRuntimeUrlResolver();
  configureRuntimeUrlResolver({ apiBaseUrl: 'http://127.0.0.1:7878' });
  opencodeClient.reconnectToRuntimeBaseUrl();
  restoreRuntime = () => { setRuntimeUrlResolver(resolver); opencodeClient.reconnectToRuntimeBaseUrl(); };
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}));
  restoreFetch = () => fetchSpy.mockRestore();
  dom = new Window({ url: 'http://localhost' });
  dom.document.write('<!doctype html><html><body></body></html>');
  for (const [name, value] of Object.entries({
    window: dom, document: dom.document, navigator: dom.navigator,
    localStorage: dom.localStorage, Event: dom.Event, CustomEvent: dom.CustomEvent, KeyboardEvent: dom.KeyboardEvent,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    Element: dom.Element, HTMLElement: dom.HTMLElement, Node: dom.Node,
    customElements: dom.customElements,
    MutationObserver: dom.MutationObserver, ResizeObserver: dom.ResizeObserver,
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom), IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  useUIStore.setState({ contextPanelByDirectory: {}, contextSurfaceZones: {} });
  const { useDirectoryStore } = await import('@/stores/useDirectoryStore');
  useDirectoryStore.setState({ currentDirectory: '/repo' });
  const { useSessionUIStore } = await import('@/sync/session-ui-store');
  useSessionUIStore.setState((state) => ({ currentSessionId: null, newSessionDraft: { ...state.newSessionDraft, open: false } }));
  useTerminalStore.setState({ hasHydrated: true });
  observedDirectories = [];
  const capture = useTerminalStore.getState().captureStartedActionMutationRevisions;
  const captureSpy = spyOn(useTerminalStore.getState(), 'captureStartedActionMutationRevisions').mockImplementation((directory) => {
    observedDirectories.push(directory);
    return capture(directory);
  });
  restoreCapture = () => captureSpy.mockRestore();
  useUIStore.getState().openContextPanelTab('/repo', { mode: 'terminal', targetDirectory: '/worktree' });
  const host = document.createElement('div');
  const zone = document.createElement('div');
  document.body.append(host, zone);
  setZoneBody('right', zone);
  root = createRoot(host);
  const { SyncProvider } = await import('@/sync/sync-context');
  const { OpenCode } = await import('@opencode/client');
  const { createWebAPIs } = await import('../../../../../web/src/api/index');
  const web = createWebAPIs();
  const apis = { ...web, terminal: { ...web.terminal, listSessions: () => new Promise<never>(() => {}) } };
  const sdk = OpenCode.make({ baseUrl: 'http://terminal.test', fetch: () => new Promise<Response>(() => {}) });
  const theme = getDefaultTheme(false);
  const themeContext: ThemeContextValue = {
    currentTheme: theme, availableThemes: [theme], customThemeIds: [], setTheme: () => {}, customThemesLoading: false,
    reloadCustomThemes: async () => {}, importTheme: async () => theme, deleteImportedTheme: async () => {},
    isSystemPreference: false, setSystemPreference: () => {}, themeMode: 'light', setThemeMode: () => {},
    lightThemeId: theme.metadata.id, darkThemeId: theme.metadata.id, setLightThemePreference: () => {}, setDarkThemePreference: () => {},
  };
  const { ContextSurfacePanes } = await import('../ContextSurfacePanes');
  await act(async () => root.render(React.createElement(I18nProvider, null,
    React.createElement(ThemeSystemContext.Provider, { value: themeContext },
      React.createElement(RuntimeAPIContext.Provider, { value: apis },
        React.createElement(SyncProvider, { backend: createOpenCodeBackend(sdk), directory: '/repo', children: React.createElement(ContextSurfacePanes) }),
      ),
    ),
  )));
});
afterEach(async () => {
  await act(async () => root.unmount());
  restoreCapture();
  restoreFetch();
  restoreRuntime();
  useZoneHostsStore.setState({ body: { left: null, right: null, bottom: null } });
  await dom.happyDOM.close();
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

test('keeps a singleton terminal tab lookup independent of the active tab', async () => {
  const terminal = [...document.querySelectorAll('div')].filter((node) => node.textContent === 'Select a session to open the terminal.').at(-1);
  expect(terminal).toBeDefined();
  await act(async () => useUIStore.getState().openContextPanelTab('/repo', { mode: 'git' }));
  expect(terminal?.isConnected).toBe(true);
});

test('passes the stored terminal targetDirectory into the mounted TerminalView', async () => {
  expect(observedDirectories).toEqual(['/worktree']);
  await act(async () => useUIStore.getState().openContextPanelTab('/repo', { mode: 'git' }));
  expect(observedDirectories).toEqual(['/worktree']);
});

test('keeps the editable side chat composer while preparation completes', async () => {
  const { useProjectsStore } = await import('@/stores/useProjectsStore');
  useProjectsStore.setState({ projects: [{ id: 'repo', path: '/repo', label: 'Repo' }] });
  const key = 'creating-side-chat:test';
  const identity = { runtimeKey: getRuntimeKey(), directory: '/repo', sessionId: key };
  const sideChatDraft = { key, parentSessionId: null, backendID: 'opencode', attachmentTarget: { current: identity } };
  await act(async () => useUIStore.getState().openContextPanelTab('/repo', { mode: 'chat', dedupeKey: key, creatingSideChat: true, sideChatDraft }));
  const element = document.querySelector<HTMLElement>('[contenteditable="true"]')!;
  const editor = EditorView.findFromDOM(element)!;
  await act(async () => {
    editor.focus();
    editor.dispatch({ changes: { from: 0, insert: 'typing while preparing' }, selection: { anchor: 6 } });
  });
  expect(element.textContent).toBe('typing while preparing');
  expect(document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
  expect(document.querySelector<HTMLInputElement>('input[type="file"]')?.disabled).toBe(false);
  await act(async () => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    element.closest('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  expect(element.textContent).toBe('typing while preparing');
  const destination = { ...identity, sessionId: 'ses_ready' };
  await act(async () => {
    getSyncChildStores().ensureChild('/repo', { bootstrap: false }).setState({ session: [{
      id: destination.sessionId, projectID: 'repo', directory: '/repo', title: 'Side chat', backendID: 'opencode',
      time: { created: 1, updated: 1 }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }] });
    sideChatDraft.attachmentTarget.current = destination;
    useInputStore.getState().moveAttachedFiles(identity, destination);
    useUIStore.getState().openContextPanelTab('/repo', { mode: 'chat', dedupeKey: `session:${destination.sessionId}`, sideChatDraft });
    useUIStore.getState().closeContextPanelTab('/repo', 'chat:creating-side-chat:test');
  });
  expect(document.querySelector('[contenteditable="true"]')).toBe(element);
  expect(element.textContent).toBe('typing while preparing');
  expect(editor.state.selection.main.anchor).toBe(6);
  expect(document.activeElement).toBe(element);
  expect(document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false);
  await act(async () => useUIStore.getState().closeContextPanelTab('/repo', `chat:session:${destination.sessionId}`));
  expect(document.querySelector('[role="status"]')).toBeNull();
});
