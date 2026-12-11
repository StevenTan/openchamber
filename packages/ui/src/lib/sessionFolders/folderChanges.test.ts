import { describe, expect, test } from 'bun:test';
import { applyFolderChange, chatPlacement, folderChangeSchema, type FolderChange } from './folderChanges';

const folder = (id: string, sessionIds: string[] = []) => ({ id, name: id, sessionIds, createdAt: 1, parentId: null });
const map = (holding: Record<string, string[]>) => ({ '/repo': Object.entries(holding).map(([id, sessionIds]) => folder(id, sessionIds)) });
const heldBy = (result: ReturnType<typeof applyFolderChange>, sessionId: string) => chatPlacement(result['/repo'], [sessionId])[sessionId];

describe('folder order', () => {
  test('moves siblings before or after one another, preserving hierarchy and membership', () => {
    const a = folder('a', ['s1']);
    const b = folder('b');
    const children = ['a1', 'a2'].map((id) => ({ ...folder(id, [id]), parentId: 'a' }));
    const start = { '/repo': [a, ...children, b], '/other': [folder('other')] };
    const move = (folderId: string, targetId: string, position: 'before' | 'after'): FolderChange => ({ type: 'reorder', scopeKey: '/repo', folderId, targetId, position });
    const reordered = applyFolderChange(start, folderChangeSchema.parse(JSON.parse(JSON.stringify(move('b', 'a', 'before')))));
    expect(reordered['/repo']?.map((entry) => entry.id)).toEqual(['b', 'a', 'a1', 'a2']);
    expect(reordered['/other']).toBe(start['/other']);
    expect(reordered['/repo']?.find((entry) => entry.id === 'a')).toBe(a);
    const nested = applyFolderChange(reordered, move('a1', 'a2', 'after'));
    expect(nested['/repo']?.map((entry) => entry.id)).toEqual(['b', 'a', 'a2', 'a1']);
    expect(nested['/repo']?.find((entry) => entry.id === 'a1')).toBe(children[0]);
    expect(applyFolderChange(nested, move('a1', 'b', 'before'))).toBe(nested);
    expect(applyFolderChange(nested, move('a1', 'a2', 'after'))).toBe(nested);
  });
});

describe('a move with the place it started from', () => {
  test('applies while the chat is still there', () => {
    const start = map({ p: ['s1'], x: [] });
    const moved = applyFolderChange(start, { type: 'assign', scopeKey: '/repo', folderId: 'x', sessionIds: ['s1'], from: { s1: 'p' } });
    expect(heldBy(moved, 's1')).toBe('x');
  });

  test('leaves a chat that moved elsewhere since, and changes nothing else', () => {
    const start = map({ p: [], x: [], y: ['s1'] });
    expect(applyFolderChange(start, { type: 'assign', scopeKey: '/repo', folderId: 'x', sessionIds: ['s1'], from: { s1: 'p' } })).toBe(start);
    expect(applyFolderChange(start, { type: 'unassign', scopeKey: '/repo', sessionIds: ['s1'], from: { s1: 'p' } })).toBe(start);
  });

  test('sent twice, it stays where the first one put it', () => {
    const start = map({ p: [], x: ['s1'] });
    expect(applyFolderChange(start, { type: 'assign', scopeKey: '/repo', folderId: 'x', sessionIds: ['s1'], from: { s1: 'p' } })).toBe(start);
  });

  test('moves only the chats of a batch that are still in place', () => {
    const start = map({ p: ['s1'], x: [], y: ['s2'] });
    const moved = applyFolderChange(start, { type: 'assign', scopeKey: '/repo', folderId: 'x', sessionIds: ['s1', 's2'], from: { s1: 'p', s2: 'p' } });
    expect(heldBy(moved, 's1')).toBe('x');
    expect(heldBy(moved, 's2')).toBe('y');
  });

  test('a chat that was in no folder is moved only while it is in none', () => {
    const unfiled = map({ x: [] });
    expect(heldBy(applyFolderChange(unfiled, { type: 'assign', scopeKey: '/repo', folderId: 'x', sessionIds: ['s1'], from: { s1: null } }), 's1')).toBe('x');
    const filed = map({ x: [], y: ['s1'] });
    expect(applyFolderChange(filed, { type: 'assign', scopeKey: '/repo', folderId: 'x', sessionIds: ['s1'], from: { s1: null } })).toBe(filed);
  });

  test('a chat whose folder another client deleted can still be moved', () => {
    const start = map({ x: [] });
    expect(heldBy(applyFolderChange(start, { type: 'assign', scopeKey: '/repo', folderId: 'x', sessionIds: ['s1'], from: { s1: 'deleted' } }), 's1')).toBe('x');
  });

  test('a move an older version queued, with no starting place, still applies', () => {
    const start = map({ x: [], y: ['s1'] });
    expect(heldBy(applyFolderChange(start, { type: 'assign', scopeKey: '/repo', folderId: 'x', sessionIds: ['s1'] }), 's1')).toBe('x');
  });

  test('keeps the starting place through the stored queue', () => {
    const change: FolderChange = { type: 'assign', scopeKey: '/repo', folderId: 'x', sessionIds: ['s1', 's2'], from: { s1: 'p', s2: null } };
    expect(folderChangeSchema.parse(JSON.parse(JSON.stringify(change)))).toEqual(change);
  });
});
