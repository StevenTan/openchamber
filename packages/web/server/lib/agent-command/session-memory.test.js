import { expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createConversationStorage } from '../agent-backends/conversation-storage.js';
import { createSessionMemory } from './src/session-memory.ts';

function fixture() {
  const memory = createSessionMemory();
  const call = async (name, input, sessionID = 'session-a') => {
    const result = memory[name](input, sessionID);
    return name === 'load' ? result.value : result;
  };
  return { memory, call };
}

it('saves JSON snapshots across calls and overwrites existing keys', async () => {
  const { call } = fixture();
  const value = { items: [1, true, null, { text: '你好' }] };
  expect(await call('store', { key: 'result', value })).toEqual({ key: 'result' });
  value.items.push('input changed');
  const loaded = await call('load', { key: 'result' });
  expect(loaded).toEqual({ items: [1, true, null, { text: '你好' }] });
  loaded.items.push('output changed');
  expect(await call('load', { key: 'result' })).toEqual({ items: [1, true, null, { text: '你好' }] });
  await call('store', { key: 'result', value: 'replacement' });
  expect(await call('load', { key: 'result' })).toBe('replacement');
});

it('persists snapshots and recency across restarts, keeping fork and deletion boundaries', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'session-store-'));
  let history = createConversationStorage(directory);
  try {
    const key = 'item\0one';
    const description = 'a\0b';
    history.memory.store({ key, description, value: { a: '你好' } }, 'draft');
    history.memory.store({ key: 'two', value: 2 }, 'draft');
    history.memory.load({ key }, 'draft');
    history.rename('draft', 'parent');
    history.copy('parent', 'fork');
    history.close();
    history = createConversationStorage(directory);
    expect(history.memory.list('parent', 1)).toEqual([{ key, description, bytes: 14 }]);
    expect(history.memory.load({ key }, 'parent')).toEqual({ value: { a: '你好' }, storeDescription: description });
    expect(history.memory.list('fork')).toEqual([]);
    history.memory.store({ key, value: false }, 'fork');
    expect(history.memory.delete(key, 'parent').deleted).toBe(true);
    history.close();
    history = createConversationStorage(directory);
    expect(history.memory.load({ key }, 'parent')).toEqual({});
    expect(history.memory.load({ key: 'two' }, 'parent')).toEqual({ value: 2 });
    history.remove('parent');
    expect(history.memory.list('parent')).toEqual([]);
    expect(history.memory.load({ key }, 'fork')).toEqual({ value: false });
  } finally {
    history.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it('measures serialized UTF-8 and rejects oversized replacements without changing recency', () => {
  const memory = createSessionMemory();
  try {
    const value = '界'.repeat(349524) + '"';
    memory.store({ key: 'a', value }, 's');
    memory.store({ key: 'b', value: null }, 's');
    expect(() => memory.store({ key: 'a', value: value + 'x' }, 's')).toThrow(/1 MiB/);
    expect(memory.list('s')).toEqual([{ key: 'b', bytes: 4 }, { key: 'a', bytes: 1048576 }]);
    expect(memory.load({ key: 'a' }, 's')).toEqual({ value });
  } finally {
    memory.close();
  }
});

it('evicts only the oldest keys needed to fit 16 MiB after a replacement', () => {
  const memory = createSessionMemory();
  try {
    const full = 'a'.repeat(1024 * 1024 - 2);
    const small = 'b'.repeat(8192 - 2);
    memory.store({ key: '1', value: true }, 'other');
    for (let i = 0; i < 128; i++) memory.store({ key: String(i), value: small }, 's');
    for (let i = 0; i < 15; i++) memory.store({ key: 'large' + i, value: full }, 's');
    memory.load({ key: '0' }, 's');
    memory.store({ key: '1', value: small }, 's');
    expect(memory.list('s')).toHaveLength(143);
    memory.store({ key: '127', value: 'c'.repeat(3 * 8192 - 2) }, 's');
    const keys = memory.list('s');
    expect(keys).toHaveLength(141);
    expect(keys.slice(0, 3).map(entry => entry.key)).toEqual(['127', '1', '0']);
    expect(keys.at(-1).key).toBe('4');
    expect(keys.reduce((sum, entry) => sum + entry.bytes, 0)).toBe(16 * 1024 * 1024);
    expect(memory.load({ key: '2' }, 's')).toEqual({});
    expect(memory.load({ key: '3' }, 's')).toEqual({});
    expect(memory.load({ key: '1' }, 'other')).toEqual({ value: true });
  } finally {
    memory.close();
  }
});

it('isolates keys by the native calling session', async () => {
  const { call } = fixture();
  await call('store', { key: 'result', value: 'A' });
  expect(await call('load', { key: 'result' }, 'session-b')).toBeUndefined();
  await call('store', { key: 'result', value: 'B' }, 'session-b');
  expect(await call('load', { key: 'result' })).toBe('A');
  expect(await call('load', { key: 'result' }, 'session-b')).toBe('B');
});

it('distinguishes saved null and false values from missing keys', async () => {
  const { call } = fixture();
  for (const value of [null, false, 0, '']) {
    await call('store', { key: 'result', value });
    expect(await call('load', { key: 'result' })).toBe(value);
  }
  expect(await call('load', { key: 'missing' })).toBeUndefined();
  expect(await call('load', { key: 'result' })).toBe('');
});

it('clears one session while retaining other sessions', async () => {
  const { memory, call } = fixture();
  await call('store', { key: 'result', value: 'A' });
  await call('store', { key: 'result', value: 'B' }, 'session-b');
  memory.clear('session-a');
  expect(await call('load', { key: 'result' })).toBeUndefined();
  expect(await call('load', { key: 'result' }, 'session-b')).toBe('B');
});
