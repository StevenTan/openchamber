import React, { act } from 'react';
import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import type { Session } from '@/lib/opencode/model';
import { I18nProvider } from '@/lib/i18n';
import { replaceGlobalSessionStatusById } from '@/sync/global-session-status';
import { useGlobalSessionsStore } from '@/stores/useGlobalSessionsStore';

test('folder headers expose actions and show collapsed activity without mounting descendants', async () => {
  const dom = new Window({ url: 'http://localhost' });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries({
    window: dom, document: dom.document, navigator: dom.navigator,
    Node: dom.Node, Element: dom.Element, HTMLElement: dom.HTMLElement,
    MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent, DOMRect: dom.DOMRect,
    MutationObserver: dom.MutationObserver, ResizeObserver: dom.ResizeObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom), IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import('react-dom/client');
  const { SessionSidebarFolderItem } = await import('./SessionSidebarFolderItem');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const actions: string[] = [];
  let toggles = 0;
  const originalSessions = useGlobalSessionsStore.getState();
  const session = (id: string, parentID?: string): Session => ({
    id, parentID, title: id, directory: '/repo', projectID: 'project', cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: 1, updated: 1 },
  });
  const sessions = [{ session: session('parent'), worktree: null, children: [{ session: session('child', 'parent'), worktree: null, children: [] }] }];
  const render = (isCollapsed = true, archivedBucket = false) => root.render(
    <I18nProvider><SessionSidebarFolderItem
      folder={{ id: 'folder', name: 'Folder', createdAt: 1, sessionIds: ['parent'] }}
      sessions={[]} activityNodes={sessions}
      isCollapsed={isCollapsed} archivedBucket={archivedBucket} renderBody={false}
      onToggle={() => { toggles += 1; }} onRename={(name) => actions.push(`rename:${name}`)} onDelete={() => actions.push('delete')}
      onNewSession={() => actions.push('session')} onNewFolder={() => actions.push('folder')}
    ><div data-hidden-session="child">Child session</div></SessionSidebarFolderItem></I18nProvider>,
  );
  try {
    replaceGlobalSessionStatusById(new Map());
    useGlobalSessionsStore.getState().applySnapshot([session('parent'), session('child', 'parent')], []);
    await act(async () => render());
    await act(async () => replaceGlobalSessionStatusById(new Map([['child', { status: { type: 'busy' }, directory: '/repo' }]])));
    expect(container.querySelector('[aria-label="Session active"]')).not.toBeNull();
    expect(container.querySelector('[data-hidden-session]')).toBeNull();
    // A subtask's finished turn reports to its parent, never on its own.
    await act(async () => {
      replaceGlobalSessionStatusById(new Map());
      useGlobalSessionsStore.getState().upsertSession({ ...session('child', 'parent'), time: { created: 1, updated: 2, idle: 2 } });
      render();
    });
    expect(container.querySelector('[aria-label="Session active"]')).toBeNull();
    expect(container.querySelector('[aria-label="Unread updates"]')).toBeNull();
    await act(async () => useGlobalSessionsStore.getState().upsertSession({ ...session('parent'), time: { created: 1, updated: 3, idle: 3 } }));
    expect(container.querySelector('[aria-label="Unread updates"]')).not.toBeNull();
    await act(async () => render(false));
    expect(container.querySelector('[aria-label="Unread updates"]')).toBeNull();
    await act(async () => render(true, true));
    expect(container.querySelector('[aria-label="Unread updates"]')).toBeNull();
    await act(async () => render());
    const header = container.querySelector('[aria-label="Expand folder Folder"]');
    expect(header).not.toBeNull();
    expect(container.querySelector('button[aria-label="Delete folder Folder"]')).toBeNull();
    await act(async () => header?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 30, clientY: 30 })));
    const menuItems = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(menuItems.map((item) => item.textContent)).toEqual(['New session', 'Rename', 'New folder...', 'Delete']);
    await act(async () => menuItems.find((item) => item.textContent === 'New folder...')?.click());
    expect(actions).toEqual(['folder']);
    expect(toggles).toBe(1);
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="More"]')?.click());
    const moreItems = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(moreItems.map((item) => item.textContent)).toEqual(['New session', 'Rename', 'New folder...', 'Delete']);
    expect(toggles).toBe(1);
    await act(async () => moreItems.find((item) => item.textContent === 'Delete')?.click());
    expect(actions).toEqual(['folder', 'delete']);
    expect(toggles).toBe(1);
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="More"]')?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })));
    expect(toggles).toBe(1);
    await act(async () => header?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })));
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === 'Rename')?.click());
    const renameInput = container.querySelector('input');
    expect(renameInput).not.toBeNull();
    const inputContextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    await act(async () => renameInput?.dispatchEvent(inputContextMenu));
    expect(inputContextMenu.defaultPrevented).toBe(false);
    await act(async () => renameInput?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' })));
    await act(async () => render(true, true));
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="More"]')?.click());
    expect([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) => item.textContent)).toEqual(['Delete archived sessions in folder Folder']);
  } finally {
    await act(async () => root.unmount());
    replaceGlobalSessionStatusById(new Map());
    useGlobalSessionsStore.setState(originalSessions);
    container.remove();
    await dom.happyDOM.abort();
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
