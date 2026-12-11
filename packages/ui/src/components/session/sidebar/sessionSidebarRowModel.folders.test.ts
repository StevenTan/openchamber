import { describe, expect, test } from 'bun:test';
import type { Session } from '@/lib/opencode/model';
import { buildSessionSidebarRowModel, type SessionSidebarBlock, type SessionSidebarRowModelArgs, type SessionSidebarWorkEntry } from './sessionSidebarRowModel';
import type { ProjectSection } from './projects/sessionProjectRender';
import type { DirectoryOwner } from './sessions/sessionOwnership';
import { getWorkFolderOwnerKey } from './sessions/sessionFolderIdentity';
import type { SessionGroup, SessionNode } from './types';

const session = (id: string, directory: string): Session => ({
  id, projectID: 'p', directory, title: id, cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 1 },
});
const node = (id: string, directory = '/repo'): SessionNode => ({ session: session(id, directory), children: [], worktree: null });
const rootGroup = (sessions: SessionNode[]): SessionGroup => ({
  id: 'main', label: 'main', branch: null, description: null, isMain: true, worktree: null,
  directory: '/repo', folderScopeKey: '/repo', sessions,
});
const worktreeGroup = (sessions: SessionNode[]): SessionGroup => ({
  ...rootGroup(sessions), id: 'worktree:/wt', label: 'wt', branch: 'feature/wt', isMain: false, directory: '/wt', folderScopeKey: '/wt',
  worktree: { path: '/wt', projectDirectory: '/repo', branch: 'feature/wt', label: 'wt' },
});
const rootOwner: DirectoryOwner = { projectId: 'p', projectRoot: '/repo', scopeDirectory: '/repo', kind: 'project' };
const worktreeOwner: DirectoryOwner = { projectId: 'p', projectRoot: '/repo', scopeDirectory: '/wt', kind: 'worktree' };

const build = (overrides: Partial<SessionSidebarRowModelArgs>) => {
  const sections: ProjectSection[] = [{
    project: { id: 'p', normalizedPath: '/repo' },
    groups: [rootGroup([node('root')]), worktreeGroup([node('wt', '/wt')])],
  }];
  return buildSessionSidebarRowModel({
    mode: 'normal', sections, authoritativeSections: sections, chatGroup: null,
    foldersMap: { '/repo': [{ id: 'f', name: 'Folder', createdAt: 1, sessionIds: ['root'] }] },
    collapsedProjects: new Set(), collapsedGroups: new Set(),
    collapsedFolders: new Set(), collapsedActivities: new Set(), expandedParents: new Set(),
    visibleCountByContainer: new Map(), pinnedSessionIds: new Set(), sessionOrderIndex: new Map(), groupStatusByKey: new Map(),
    folderAuthorityByOwner: new Map([
      ['p', { scopeKeys: ['/repo'], complete: true }],
      [getWorkFolderOwnerKey('/wt'), { scopeKeys: ['/wt'], complete: true }],
    ]),
    sessionOwnerById: new Map([['root', rootOwner], ['wt', worktreeOwner]]),
    activeProjectId: 'p', singleProjectMode: false, singleProjectId: null, showOnlyMainWorkspace: false, hideDirectoryControls: false,
    ...overrides,
  });
};
const folderRow = (model: ReturnType<typeof build>) => {
  const row = model.rows.find((candidate) => candidate.kind === 'folder-header');
  if (row?.kind !== 'folder-header') throw new Error('No folder row');
  return row;
};
const sessionRow = (model: ReturnType<typeof build>, id: string) => {
  const row = model.rows.find((candidate) => candidate.kind === 'session' && candidate.node.session.id === id);
  if (row?.kind !== 'session') throw new Error(`No row for ${id}`);
  return row;
};

describe('sidebar folder ownership', () => {
  test('a worktree session owns only its worktree folders, and selects with its project', () => {
    const model = build({});
    expect(sessionRow(model, 'root').ownerKey).toBe('p');
    expect(sessionRow(model, 'wt').ownerKey).toBe(getWorkFolderOwnerKey('/wt'));
    expect(sessionRow(model, 'wt').selectionScopeKey).toBe('p');
    expect(model.folderOwnerKeyBySessionId.get('wt')).toBe(getWorkFolderOwnerKey('/wt'));
    expect(model.folderDropTargets.map((target) => target.ownerKey)).toEqual(['p']);
  });

  test('a folder inside a worktree takes that worktree\'s sessions', () => {
    const model = build({ foldersMap: { '/wt': [{ id: 'w', name: 'Old', createdAt: 1, sessionIds: [] }] } });
    expect(model.folderDropTargets.map(({ ownerKey, enabled }) => ({ ownerKey, enabled }))).toEqual([{ ownerKey: getWorkFolderOwnerKey('/wt'), enabled: true }]);
  });
});

describe('sidebar folders in the list by time', () => {
  const entry = (id: string): SessionSidebarWorkEntry => ({ kind: 'session', item: { node: node(id), projectId: 'p', groupDirectory: '/repo', secondaryMeta: null } });
  const summary = (model: ReturnType<typeof build>) => model.rows.flatMap((row) => {
    if (row.kind === 'activity-header') return [row.activityKey];
    if (row.kind === 'folder-header') return [`folder:${row.displayName}`];
    return row.kind === 'session' ? [row.node.session.id] : [];
  });

  test('folders lead the list and hold what is filed in them', () => {
    const model = build({ timeEntries: [entry('other')], foldersMap: { '/repo': [{ id: 'f', name: 'Folder', createdAt: 1, sessionIds: ['root'] }] } });
    expect(summary(model)).toEqual(['timeline', 'folder:Folder', 'root', 'other']);
  });

  test('a list holding only folders still shows, and a collapsed zone hides them', () => {
    expect(summary(build({ timeEntries: [] }))).toEqual(['timeline', 'folder:Folder', 'root']);
    expect(summary(build({ timeEntries: [], collapsedActivities: new Set(['timeline']) }))).toEqual(['timeline']);
  });

  test('a project a group of projects took keeps its folders there', () => {
    const blocks: SessionSidebarBlock[] = [{ kind: 'projects', excludedProjectIds: new Set(['p']) }];
    expect(summary(build({ timeEntries: [entry('other')], blocks }))).toEqual(['timeline', 'other']);
  });

  test('a collapsed zone with only folders hides the load statuses too', () => {
    const groupStatusByKey = new Map([['p:main', { state: 'loading' as const, directory: null, canGrantAccess: false }]]);
    expect(build({ timeEntries: [], groupStatusByKey }).rows.filter((row) => row.kind === 'status')).toHaveLength(1);
    const collapsed = build({ timeEntries: [], groupStatusByKey, collapsedActivities: new Set(['timeline']) });
    expect(collapsed.rows.filter((row) => row.kind === 'status')).toHaveLength(0);
  });

  test('a filed worktree sits in its folder', () => {
    const model = build({ timeEntries: [], foldersMap: { '/repo': [{ id: 'f', name: 'Folder', createdAt: 1, sessionIds: ['worktree:/wt'] }] } });
    expect(folderRow(model).memberCount).toBe(1);
    expect(model.rows.filter((row) => row.kind === 'group-header')).toHaveLength(1);
  });
});

describe('sidebar folder members', () => {
  test('a session a section took still counts, so the folder keeps its collapse', () => {
    const model = build({ movedSessionIds: new Set(['root']), collapsedFolders: new Set(['f']) });
    const row = folderRow(model);
    expect(row.empty).toBe(true);
    expect(row.memberCount).toBe(1);
  });

  test('a worktree a section took counts too', () => {
    const model = build({
      foldersMap: { '/repo': [{ id: 'f', name: 'Folder', createdAt: 1, sessionIds: ['worktree:/wt'] }] },
      movedGroupKeys: new Set(['p:worktree:/wt']),
    });
    expect(folderRow(model).memberCount).toBe(1);
  });

  test('a folder with nothing in it has no members', () => {
    const model = build({ foldersMap: { '/repo': [{ id: 'f', name: 'Folder', createdAt: 1, sessionIds: ['gone'] }] } });
    expect(folderRow(model).memberCount).toBe(0);
  });
});

test('nested folders use their own names and indent every contained row', () => {
  const foldersMap = { '/repo': [
    { id: 'outer', name: 'Outer', createdAt: 1, sessionIds: [] },
    { id: 'inner', name: 'Inner', parentId: 'outer', createdAt: 2, sessionIds: [] },
    { id: 'leaf', name: 'Leaf', parentId: 'inner', createdAt: 3, sessionIds: ['root', 'worktree:/wt'] },
  ] };
  for (const mode of [{}, { timeEntries: [] }]) {
    const model = build({ ...mode, foldersMap });
    const outer = folderRow(model);
    expect(model.rows.flatMap((row) => row.kind === 'folder-header'
      ? [[row.displayName, row.depth]]
      : row.kind === 'session' && row.node.session.id === 'root' ? [['root', row.depth]] : [])).toEqual([
      ['Outer', outer.depth], ['Inner', outer.depth + 1], ['Leaf', outer.depth + 2], ['root', outer.depth + 3],
    ]);
    const collapsed = build({ ...mode, foldersMap, collapsedFolders: new Set(['outer']) });
    expect(collapsed.rows.filter((row) => row.kind === 'folder-header').map((row) => row.displayName)).toEqual(['Outer']);
    expect(collapsed.rows.some((row) => row.kind === 'session' && row.node.session.id === 'root')).toBe(false);
    const innerCollapsed = build({ ...mode, foldersMap, collapsedFolders: new Set(['inner']) });
    expect(innerCollapsed.rows.filter((row) => row.kind === 'folder-header').map((row) => row.displayName)).toEqual(['Outer', 'Inner']);
  }
  const filedWorktree = build({ timeEntries: [], foldersMap });
  expect(filedWorktree.rows.find((row) => row.kind === 'group-header')?.depth).toBe(folderRow(filedWorktree).depth + 3);
  expect(sessionRow(filedWorktree, 'wt').depth).toBe(folderRow(filedWorktree).depth + 4);
});

test('folders follow saved sibling order and precede direct sessions at every level', () => {
  const sections: ProjectSection[] = [{ project: { id: 'p', normalizedPath: '/repo' }, groups: [rootGroup([node('root'), node('child'), node('outside')])] }];
  const model = build({ sections, authoritativeSections: sections, foldersMap: { '/repo': [
    { id: 'b', name: 'B', createdAt: 2, sessionIds: [] },
    { id: 'a', name: 'A', createdAt: 1, sessionIds: ['root'] },
    { id: 'a2', name: 'A2', parentId: 'a', createdAt: 4, sessionIds: ['child'] },
    { id: 'a1', name: 'A1', parentId: 'a', createdAt: 3, sessionIds: [] },
  ] } });
  expect(model.rows.flatMap((row) => row.kind === 'folder-header' ? [row.folder.id] : row.kind === 'session' ? [row.node.session.id] : [])).toEqual([
    'b', 'a', 'a2', 'child', 'a1', 'root', 'outside',
  ]);
});

test('each folder reveals batches of its own root sessions', () => {
  const roots = Array.from({ length: 10 }, (_, i) => node(`root-${i}`));
  roots[0]!.children.push({ ...node('subagent'), session: { ...session('subagent', '/repo'), parentID: 'root-0' } });
  const nested = Array.from({ length: 8 }, (_, i) => node(`nested-${i}`));
  const sections: ProjectSection[] = [{ project: { id: 'p', normalizedPath: '/repo' }, groups: [rootGroup([...roots, ...nested, node('outside')])] }];
  const input = {
    sections, authoritativeSections: sections,
    foldersMap: { '/repo': [
      { id: 'f', name: 'Folder', createdAt: 1, sessionIds: roots.map(n => n.session.id) },
      { id: 'nested', parentId: 'f', name: 'Nested', createdAt: 2, sessionIds: nested.map(n => n.session.id) },
    ] },
    expandedParents: new Set(['project:active:root-0']),
  };
  const first = build(input);
  const controls = first.rows.filter(row => row.kind === 'show-control');
  expect(controls).toHaveLength(2);
  expect(controls[1]).toMatchObject({ more: true, fewer: false, currentCount: 7, increment: 7, depth: folderRow(first).depth + 1 });
  expect(controls[1]?.hiddenNodes.map(n => n.session.id)).toEqual(['root-7', 'root-8', 'root-9']);
  expect(first.rows.filter(row => row.kind === 'session').map(row => row.node.session.id)).toEqual([
    ...nested.slice(0, 7).map(n => n.session.id),
    ...roots.slice(0, 1).map(n => n.session.id), 'subagent', ...roots.slice(1, 7).map(n => n.session.id), 'outside',
  ]);
  const reveal = controls[1]!;
  const expanded = build({ ...input, visibleCountByContainer: new Map([[reveal.containerKey, reveal.currentCount + reveal.increment]]) });
  expect(expanded.rows.find(row => row.kind === 'show-control' && row.containerKey === reveal.containerKey)).toMatchObject({ more: false, fewer: true, currentCount: 10 });
  expect(expanded.rows.filter(row => row.kind === 'session' && row.node.session.id.startsWith('nested-'))).toHaveLength(7);
  const reset = build({ ...input, visibleCountByContainer: new Map() });
  expect(reset.rows.find(row => row.kind === 'show-control')).toMatchObject({ currentCount: 7, fewer: false });
  const custom = build({ ...input, sessionBatchSize: 3 });
  expect(custom.rows.filter(row => row.kind === 'show-control').map(row => [row.currentCount, row.increment])).toEqual([[3, 3], [3, 3]]);
  const folded = build({ ...input, collapsedFolders: new Set(['f']) });
  expect(folded.rows.some(row => row.kind === 'show-control')).toBe(false);
  const timeline = build({ ...input, timeEntries: [] });
  expect(timeline.rows.filter(row => row.kind === 'show-control')).toHaveLength(2);
  expect(timeline.rows.filter(row => row.kind === 'show-control')[1]).toMatchObject({ containerKey: reveal.containerKey });
  const timelineExpanded = build({ ...input, timeEntries: [], visibleCountByContainer: new Map([[reveal.containerKey, 14]]) });
  expect(timelineExpanded.rows.filter(row => row.kind === 'show-control')[1]).toMatchObject({ currentCount: 10, fewer: true });
  expect(timeline.sessionById.has('root-9')).toBe(true);
  const work = worktreeGroup(roots.map(n => ({ ...n, session: { ...n.session, directory: '/wt' } })));
  const zoned = build({
    sections: [{ project: sections[0]!.project, groups: [work] }],
    foldersMap: { '/wt': [{ id: 'f', name: 'Folder', createdAt: 1, sessionIds: roots.map(n => n.session.id) }] },
    workEntries: [{ kind: 'group', groupKey: 'p:worktree:/wt', projectId: 'p', group: work }],
    movedGroupKeys: new Set(['p:worktree:/wt']),
  });
  expect(zoned.selectionEntries.some(entry => entry.id === 'root-9' && entry.scopeKey === 'activity:work')).toBe(true);
  const archived = build({ ...input, sections: [{ project: sections[0]!.project, groups: [{ ...rootGroup(roots), isArchivedBucket: true }] }] });
  expect(archived.rows.filter(row => row.kind === 'session')).toHaveLength(10);
  expect(archived.rows.some(row => row.kind === 'show-control')).toBe(false);
});
