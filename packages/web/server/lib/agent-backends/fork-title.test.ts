import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextForkTitle, type ForkTitleEntry } from './fork-title.js';

const entry = (id: string, title: string, forkedFromId: string | null = null): ForkTitleEntry => ({ id, title, forkedFromId });

test('fork titles continue the source family and skip occupied names', () => {
  const source = entry('source', '修复布局');
  assert.equal(nextForkTitle(source, []), '修复布局 (2)');
  const second = entry('second', '修复布局 (2)', source.id);
  const third = entry('third', '修复布局 (3)', second.id);
  const titles = [source, second, third, entry('other', '修复布局 (4)')];
  assert.equal(nextForkTitle(source, titles), '修复布局 (5)');
  assert.equal(nextForkTitle(second, titles), '修复布局 (5)');
  assert.equal(nextForkTitle(third, titles), '修复布局 (5)');
});

test('numbers in authored titles belong to that title', () => {
  const source = entry('source', '报告 (2025)');
  assert.equal(nextForkTitle(source, []), '报告 (2025) (2)');
  const renamed = entry('renamed', '排查 (8)', source.id);
  assert.equal(nextForkTitle(renamed, [source]), '排查 (8) (2)');
});

test('long fork titles retain their family while keeping the suffix within sixty characters', () => {
  const source = entry('source', '很长的会话标题'.repeat(12));
  const title = nextForkTitle(source, []);
  assert.equal(title?.length, 60);
  assert.ok(title?.endsWith('… (2)'));
  const second = entry('second', title, source.id);
  assert.equal(nextForkTitle(second, [source, second]), `${title.slice(0, -3)}(3)`);
  assert.equal(nextForkTitle(entry('empty', '  '), []), null);
});
