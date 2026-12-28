import { createOpenCodeBackend } from "@/lib/opencode/backend"
import { act, useState } from 'react';
import { expect, test } from 'bun:test';
import { createRoot } from 'react-dom/client';
import { Window } from 'happy-dom';
import { OpenCode } from '@opencode/client';
import type { JsonValue, ToolPart as ToolPartData } from '@/lib/opencode/model';
import { SyncProvider } from '@/sync/sync-context';
import { I18nProvider } from '@/lib/i18n';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import type { RuntimeAPIs } from '@/lib/api/types';
import { ThemeSystemContext, type ThemeContextValue } from '@/contexts/theme-system-context';
import { getDefaultTheme } from '@/lib/theme/themes';
import { useGuestsStore } from '@/lib/guests/store';

const { default: ToolPart } = await import('./ToolPart');
const { default: MessageBody } = await import('../MessageBody');

const unavailable = (): never => { throw new Error('Activity rendering must not call runtime APIs'); };
const runtime: RuntimeAPIs = {
  runtime: { platform: 'web', isDesktop: false, isVSCode: false },
  get terminal() { return unavailable(); },
  get git() { return unavailable(); },
  get files() { return unavailable(); },
  get settings() { return unavailable(); },
  get permissions() { return unavailable(); },
  get notifications() { return unavailable(); },
  get sourceControl() { return unavailable(); },
};

const unexpectedThemeChange = (): never => { throw new Error('Rendering must not change the theme'); };
const theme = getDefaultTheme(false);
const themeContext: ThemeContextValue = {
  currentTheme: theme,
  availableThemes: [theme],
  setTheme: unexpectedThemeChange,
  customThemesLoading: false,
  reloadCustomThemes: unexpectedThemeChange,
  importTheme: unexpectedThemeChange,
  deleteImportedTheme: unexpectedThemeChange,
  customThemeIds: [],
  isSystemPreference: false,
  setSystemPreference: unexpectedThemeChange,
  themeMode: 'light',
  setThemeMode: unexpectedThemeChange,
  lightThemeId: theme.metadata.id,
  darkThemeId: getDefaultTheme(true).metadata.id,
  setLightThemePreference: unexpectedThemeChange,
  setDarkThemePreference: unexpectedThemeChange,
};

const part: ToolPartData = {
  id: 'prt_execute', sessionID: 'ses_exec', messageID: 'msg_exec',
  type: 'tool', tool: 'execute', callID: 'call_exec',
  state: {
    status: 'completed',
    input: { code: 'const issues = await linear.list_issues({ teamId: "OPE" });\nreturn issues;' },
    output: '{"count":3}',
    metadata: {
      truncated: true,
      outputPath: '/tmp/oc-script-output.json',
      toolCalls: [
        { tool: 'linear.list_issues', status: 'completed', input: { teamId: 'OPE' } },
        { tool: 'linear.list_issues', status: 'error', input: { teamId: 'OPE' } },
        { tool: 'openchamber_web', status: 'completed', input: { action: 'browser.open' } },
        { tool: 'openchamber_web', status: 'completed', input: { action: 'browser.capture' } },
        { tool: 'opencode.worktree_list', status: 'completed', input: {} },
        { tool: 'opencode.session_rename', status: 'error', input: { title: 'x' } },
      ],
    },
    time: { start: 1, end: 2 },
  },
};

test('a Code Mode call shows its script, the tools it called, and the truncation note', async () => {
  const happyWindow = new Window({ url: 'http://localhost' });
  const globals = {
    window: happyWindow,
    document: happyWindow.document,
    navigator: happyWindow.navigator,
    localStorage: happyWindow.localStorage,
    customElements: happyWindow.customElements,
    Node: happyWindow.Node,
    Text: happyWindow.Text,
    NodeList: happyWindow.NodeList,
    Element: happyWindow.Element,
    HTMLElement: happyWindow.HTMLElement,
    SVGElement: happyWindow.SVGElement,
    Event: happyWindow.Event,
    CustomEvent: happyWindow.CustomEvent,
    requestAnimationFrame: happyWindow.requestAnimationFrame.bind(happyWindow),
    cancelAnimationFrame: happyWindow.cancelAnimationFrame.bind(happyWindow),
    getComputedStyle: happyWindow.getComputedStyle.bind(happyWindow),
    ResizeObserver: happyWindow.ResizeObserver,
    MutationObserver: happyWindow.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const sdk = OpenCode.make({
    baseUrl: 'http://localhost',
    fetch: async () => new Response('[]', { headers: { 'Content-Type': 'application/json' } }),
  });

  try {
    useGuestsStore.setState({ status: 'ready', guests: [], runtimeKey: 'test' });
    const code = 'const r = await tools.exec_command({cmd:"pwd"});\nreturn r.output;';
    for (const [summary, expanded] of [['检查工作目录', false], ['检查工作目录', true], ['   ', false]] as const) {
      const script: ToolPartData = {
        ...part, tool: 'openchamber_execute',
        state: { status: 'completed', input: { code, summary }, output: 'RESULT', time: { start: 1, end: 2 } },
      };
      await act(async () => {
        root.render(
          <SyncProvider backend={createOpenCodeBackend(sdk)} directory="">
            <I18nProvider><ThemeSystemContext.Provider value={themeContext}>
              <ToolPart part={script} isExpanded={expanded} isMobile={false} onToggle={() => {}} />
            </ThemeSystemContext.Provider></I18nProvider>
          </SyncProvider>,
        );
      });
      const header = container.querySelector('[role="button"]')?.textContent;
      if (summary.trim()) {
        expect(header).toContain(summary);
        expect(header).not.toContain('Script');
        expect(header).not.toContain('const r');
      } else {
        expect(header).toContain('const r');
      }
      if (expanded) expect(container.textContent).toContain('return r.output');
    }
    await act(async () => {
      root.render(
        <SyncProvider backend={createOpenCodeBackend(sdk)} directory="">
          <I18nProvider>
            <ThemeSystemContext.Provider value={themeContext}>
              <ToolPart part={part} isExpanded isMobile={false} onToggle={() => {}} />
            </ThemeSystemContext.Provider>
          </I18nProvider>
        </SyncProvider>,
      );
    });

    // The row is named "Script", not "execute", and carries the braces icon.
    expect(container.textContent).toContain('Script');
    expect(container.textContent).not.toContain('execute');
    expect(container.querySelector('use[href="#oc-braces"]')).not.toBeNull();

    // The description names the called tools, deduplicated and counted.
    expect(container.textContent).toContain('linear.list_issues \u00d72, OpenChamber Web ×2, Listed worktrees, session_rename');
    // The failed OpenCode call (session_rename) keeps its tool's name: its verb would claim it happened.

    // The body lists every call with its input, and reports the truncated output.
    expect(container.textContent).toContain('Tool calls');
    expect(container.textContent).toContain('{"teamId":"OPE"}');
    expect(container.textContent).toContain('Output was truncated');
    expect(container.textContent).toContain('/tmp/oc-script-output.json');

    // A script whose calls all went to one namespace carries its name and mark.
    const namespacePart: ToolPartData = {
      ...part,
      id: 'prt_namespace',
      state: {
        status: 'completed',
        input: { code: 'await tools.opencode.worktree_list({})' },
        output: '"done"',
        metadata: {
          toolCalls: [
            { tool: 'opencode.worktree_list', status: 'completed', input: {} },
            { tool: 'opencode.session_rename', status: 'completed', input: { title: 'x' } },
          ],
        },
        time: { start: 1, end: 2 },
      },
    };
    await act(async () => {
      root.render(
        <SyncProvider backend={createOpenCodeBackend(sdk)} directory="">
          <I18nProvider>
            <ThemeSystemContext.Provider value={themeContext}>
              <ToolPart part={namespacePart} isExpanded={false} isMobile={false} onToggle={() => {}} />
            </ThemeSystemContext.Provider>
          </I18nProvider>
        </SyncProvider>,
      );
    });
    expect(container.textContent).toContain('OpenCodeListed worktrees, Renamed the session');
    expect(container.textContent).not.toContain('Script');
    expect(container.querySelector('use[href="#oc-opencode"]')).not.toBeNull();

    // OpenChamber actions draw their own view of the answer, never the envelope's JSON.
    const views: Array<[string, string, { [key: string]: JsonValue }, string[]]> = [
      ['openchamber_memory', 'memory.read', { memory: { memoryId: 'm1', title: 'Telemetry caveats', type: 'reference', scope: 'project', body: 'Counts are per install.' } }, ['Read a memory', 'Reference · This project', 'Telemetry caveats', 'Counts are per install.', 'Show the raw answer']],
      ['openchamber', 'session.messages', { sessionId: 'ses_x', directory: '/repo', role: 'all', messages: [{ id: 'b', role: 'assistant', createdAt: 2, completedAt: 3, model: 'a/b', text: 'Fixed the cookie.' }] }, ['Agent · a/b', 'Fixed the cookie.', 'Open session']],
      ['openchamber', 'session.messages', { sessionId: 'ses_x', directory: '/repo', messages: [{ id: 'c', role: 'assistant', text: '', outputs: [{ tool: 'exec_command', output: 'ok', truncated: true }] }] }, ['exec_command · ok…']],
      ['openchamber', 'session.search', { directory: '/repo', hits: [{ sessionId: 'ses_ag_x', sessionTitle: 'Login', messageId: 'msg_1', snippet: 'Refresh the token.' }] }, ['Login', 'Refresh the token.']],
      ['openchamber', 'pr.watch', { watching: { url: 'https://github.com/a/b/pull/7', number: 7, title: 'Fix login', status: 'pending' }, next: 'x' }, ['#7 Fix login', 'Checks running']],
      ['openchamber', 'wait.start', { waiting: { waitId: 'wait_1', source: 'timer', extension: 'OpenChamber', title: 'Timer', label: '20 min', args: { minutes: 20 }, status: 'waiting' }, next: 'x' }, ['Timer · 20 min']],
      ['openchamber', 'wait.start', { waiting: { waitId: 'wait_2', source: 'kit/deploy', extension: 'Deploy Kit', title: 'Deploy', label: 'prod', args: {}, status: 'waiting' }, next: 'x' }, ['Deploy (prod)', 'Deploy Kit']],
      ['openchamber', 'wait.list', { waiting: [{ waitId: 'https://github.com/a/b/pull/7', source: 'pr', extension: 'OpenChamber', title: '#7 Fix login', label: 'failed', args: { url: 'https://github.com/a/b/pull/7' }, status: 'waiting' }], sources: [{ source: 'timer', extension: 'OpenChamber', title: 'Timer' }, { source: 'pr', extension: 'OpenChamber', title: 'Pull request' }] }, ['Waiting on', '#7 Fix login', 'Can wait on', 'Timer', 'Pull request']],
      ['openchamber_web', 'browser.inspect', { ok: true, selector: '#save', tag: 'button', label: 'Save', styles: { color: 'red' } }, ['button · Save', '#save', 'color', 'red']],
      ['openchamber_web', 'browser.scroll', { ok: true, scrollY: 400, maxScrollY: 1200, atTop: false, atBottom: false }, ['Position', '400 of 1200 px']],
    ];
    for (const [tool, action, data, expected] of views) {
      const viewPart: ToolPartData = {
        ...part,
        id: `prt_${action}`,
        state: {
          status: 'completed',
          input: { code: 'return await tools.x()' },
          output: JSON.stringify({ schemaVersion: 1, ok: true, action, data }),
          metadata: { toolCalls: [{ tool, status: 'completed', input: { action, parameters: {} } }] },
          time: { start: 1, end: 2 },
        },
      };
      await act(async () => {
        root.render(
          <SyncProvider backend={createOpenCodeBackend(sdk)} directory="">
            <I18nProvider>
              <ThemeSystemContext.Provider value={themeContext}>
                <ToolPart key={viewPart.id} part={viewPart} isExpanded isMobile={false} onToggle={() => {}} />
              </ThemeSystemContext.Provider>
            </I18nProvider>
          </SyncProvider>,
        );
      });
      for (const text of expected) expect(container.textContent).toContain(text);
      expect(container.textContent).not.toContain('schemaVersion');
    }
    const filePart: ToolPartData = {
      ...part, id: 'prt_files',
      state: {
        status: 'completed', input: { code: 'await tools.edit({path:"src/example.ts",oldString:"before",newString:"after"})' },
        output: 'SCRIPT_SUMMARY', time: { start: 1, end: 10 },
        metadata: { toolCalls: [{ tool: 'read', status: 'completed', input: { path: '/repo/notes.txt' } }, { tool: 'read', status: 'error', input: {} }], openchamberToolCalls: [
          { tool: 'edit', status: 'completed', input: { path: 'src/example.ts', oldString: 'before', newString: 'after' },
            output: 'EDIT_RESULT', time: { start: 2, end: 3 }, metadata: { files: [{ file: '/repo/src/example.ts', additions: 1, deletions: 1,
              patch: '--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-before\n+after\n' }] } },
          { tool: 'read', status: 'completed', input: { path: '/repo/notes.txt' }, output: 'READ_RESULT', time: { start: 4, end: 5 } },
        ] },
      },
    };
    const Activity = ({ parts }: { parts: ToolPartData[] }) => {
      const [expanded, setExpanded] = useState(new Set<string>());
      return <MessageBody messageId={part.messageID} parts={parts} isUser={false} isMessageCompleted messageFinish="stop"
        isMobile={false} copiedCode={null} onCopyCode={() => {}} expandedTools={expanded}
        onToggleTool={id => setExpanded(current => current.has(id) ? new Set() : new Set([id]))}
        onShowPopup={() => {}} streamPhase="completed" allowAnimation={false} hasTextContent={false} showReasoningTraces />;
    };
    const renderActivity = async (parts: ToolPartData[]) => act(async () => {
      root.render(
        <SyncProvider backend={createOpenCodeBackend(sdk)} directory="/repo">
          <I18nProvider>
            <ThemeSystemContext.Provider value={themeContext}>
              <RuntimeAPIContext.Provider value={runtime}><Activity parts={parts} /></RuntimeAPIContext.Provider>
            </ThemeSystemContext.Provider>
          </I18nProvider>
        </SyncProvider>,
      );
    });
    const toggle = async (text: string) => {
      const row = Array.from(container.querySelectorAll<HTMLElement>('[aria-expanded]')).find(el => el.textContent?.includes(text));
      if (!row) throw new Error(`Missing row: ${text} in ${container.textContent}`);
      await act(async () => { row.click(); });
    };
    await renderActivity([filePart]);
    expect(container.textContent).not.toContain('notes.txt');
    await toggle('Script');
    expect(container.textContent).toContain('example.ts');
    expect(container.textContent).toContain('notes.txt');
    expect(container.textContent).toContain('+1');
    expect(container.textContent).toContain('−1');
    const rows = Array.from(container.querySelectorAll('[role="button"]'));
    const editRow = rows.find(row => row.textContent?.includes('example.ts'));
    const readRow = rows.find(row => row.textContent?.includes('notes.txt'));
    if (!editRow || !readRow) throw new Error('Expected file activity rows');
    await act(async () => {
      await import('./ToolPartDiffPreview');
      editRow.querySelector<HTMLElement>('.cursor-pointer')!.click();
    });
    expect(container.querySelector('button[aria-label="Open file diff"]')).not.toBeNull();
    expect(container.textContent).not.toContain('SCRIPT_SUMMARY');
    await act(async () => { readRow.querySelector<HTMLElement>('.cursor-pointer')!.click(); });
    expect(container.textContent).toContain('READ_RESULT');
    await toggle('Script · Output');
    expect(container.textContent).toContain('SCRIPT_SUMMARY');
    expect(container.textContent).toContain('Tool calls');
    expect(container.textContent).not.toContain('{"path":"/repo/notes.txt"}');
    await toggle('Script');
    await toggle('Script');
    expect(container.textContent).toContain('notes.txt');
    expect(container.textContent).not.toContain('READ_RESULT');
    expect(container.textContent).not.toContain('SCRIPT_SUMMARY');

    const script = (id: string): ToolPartData => ({
      ...part, id, callID: `call_${id}`, tool: 'openchamber_execute',
      state: { status: 'completed', input: { code, summary: `Check ${id}` }, output: 'DONE', time: { start: 1, end: 3 } },
    });
    const command = (id: string, parent: string): ToolPartData => ({
      ...part, id, callID: `cmd_${id}`, tool: 'openchamber_commands_exec_command',
      state: { status: 'completed', input: { cmd: `echo ${id}` }, output: `result_${id}`, time: { start: 1, end: 2 },
        metadata: { codeModeParent: `call_${parent}` } },
    });
    const paired = [script('one'), script('two'), command('beta', 'two'), command('alpha', 'one'), command('orphan', 'missing')];
    await renderActivity(paired);
    expect(container.textContent).toContain('echo orphan');
    expect(container.textContent).not.toContain('echo beta');
    expect(container.textContent).not.toContain('echo alpha');
    await toggle('Check one');
    expect(container.textContent).not.toContain('echo beta');
    expect(container.textContent?.match(/echo alpha/g)).toHaveLength(1);
    await toggle('echo alpha');
    expect(container.textContent).toContain('result_alpha');
    await renderActivity([...paired, command('gamma', 'one')]);
    expect(container.textContent).toContain('echo gamma');
    expect(container.textContent).toContain('result_alpha');
    await toggle('Check one');
    await toggle('Check one');
    expect(container.textContent).not.toContain('result_alpha');
  } finally {
    await act(async () => { root.unmount(); });
    await happyWindow.happyDOM.abort();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
