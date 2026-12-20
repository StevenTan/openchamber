import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { liveContext, readAntigravityUsage, shouldCompactAntigravity } from './antigravity-usage.js';

test('live context follows the native compaction threshold while keeping ACP usage and window size', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agy-meter-'));
  const file = path.join(directory, 'conversation.db');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
    const insert = db.prepare('INSERT INTO gen_metadata(data) VALUES (?)');
    const reply = { modelID: 'neon', context: { used: 100000, limit: 1048576, compactionLimit: 204800 } };
    const update = { used: 396734, size: 1048576 };
    assert.deepEqual(liveContext(file, [], reply, update), { ...reply.context, used: update.used });
    assert.deepEqual(liveContext(file, [], reply, { used: 32000, size: 128000 }), { used: 32000, limit: 128000 });
    insert.run(Uint8Array.from([10, 14, 34, 4, 16, 255, 255, 24, 74, 6, 82, 4, 32, 128, 160, 31]));
    assert.deepEqual(liveContext(file, [], reply, update), { used: update.used, limit: update.size, compactionLimit: 409600 });
    assert.equal(shouldCompactAntigravity(file), false);
    insert.run(Uint8Array.from([10, 14, 34, 4, 16, 128, 128, 25, 74, 6, 82, 4, 32, 128, 160, 31]));
    assert.equal(shouldCompactAntigravity(file), true);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('native usage reads the latest generation and totals without creating a missing database', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agy-usage-'));
  const file = path.join(directory, 'conversation.db');
  try {
    assert.equal(readAntigravityUsage(file), undefined);
    assert.equal(existsSync(file), false);
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)');
    db.prepare('INSERT INTO steps VALUES (0, 14, ?)').run(Uint8Array.from([162, 1, 2, 24, 0]));
    db.prepare('INSERT INTO steps VALUES (1, 14, ?)').run(Uint8Array.from([162, 1, 2, 24, 1]));
    const insert = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    insert.run(0, Uint8Array.from([10, 18, 34, 10, 16, 1, 24, 3, 32, 0, 40, 9, 72, 1, 74, 4, 82, 2, 32, 64]));
    insert.run(1, Uint8Array.from([10, 18, 34, 10, 16, 5, 24, 4, 32, 2, 40, 23, 72, 2, 74, 4, 82, 2, 32, 64]));
    insert.run(2, new Uint8Array());
    db.close();
    assert.deepEqual(readAntigravityUsage(file), {
      samples: [
        { generation: 0, inputIndex: 0, tokens: { input: 1, output: 2, reasoning: 1, cache: { read: 9, write: 0 } }, context: { used: 10, limit: 64 } },
        { generation: 1, inputIndex: 1, tokens: { input: 5, output: 2, reasoning: 2, cache: { read: 23, write: 2 } }, context: { used: 30, limit: 64 } },
      ],
      sessionTokens: { input: 6, output: 4, reasoning: 3, cache: { read: 32, write: 2 } },
    });
    const firstTokens = { input: 1, output: 2, reasoning: 1, cache: { read: 9, write: 0 } };
    const incremental = readAntigravityUsage(file, { inputIndex: 1, tokens: firstTokens });
    assert.ok(incremental);
    assert.deepEqual(incremental?.samples.map(sample => sample.generation), [1]);
    assert.deepEqual(incremental?.sessionTokens, readAntigravityUsage(file)?.sessionTokens);
    assert.deepEqual(readAntigravityUsage(file, { inputIndex: 2, tokens: incremental.sessionTokens }), { samples: [], sessionTokens: incremental.sessionTokens });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
