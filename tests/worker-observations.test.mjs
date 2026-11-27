import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { observeWorkers } from '../steer-engine-management/workers.mjs';

test('仅采集有真实报到的 Worker，保留原时刻和未知容量', t => {
  const dir = mkdtempSync(join(tmpdir(), 'steer-worker-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const path = join(dir, 'hub.db');
  assert.throws(() => observeWorkers(path));
  assert.equal(existsSync(path), false);
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE seen(kind TEXT,name TEXT,seen_at TEXT)');
    const insert = db.prepare('INSERT INTO seen VALUES(?,?,?)');
    insert.run('channel', 'mail', '2026-11-27T00:00:00Z');
    assert.equal(observeWorkers(path).length, 0);
    insert.run('worker', 'mac', '2026-11-27T01:00:00Z');
    assert.deepEqual(observeWorkers(path).map(row => ({ ...row })), [
      { key:'mac', lastSeenAt:'2026-11-27T01:00:00Z', capacity:null }
    ]);
  } finally { db.close(); }
});
