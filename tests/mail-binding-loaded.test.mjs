import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { applyBusinessBinding } from '../steer-engine-management/business-bindings.mjs';

test('邮箱绑定核对当前已加载的收信来源、草稿来源和待办通道', async t => {
  const home = await mkdtemp(join(tmpdir(), 'steer-mail-binding-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const db = new DatabaseSync(join(home, 'hub.db'));
  t.after(() => db.close());
  db.exec('CREATE TABLE projections(collection TEXT, key TEXT, data TEXT, PRIMARY KEY(collection,key))');
  const put = db.prepare('INSERT OR REPLACE INTO projections VALUES(?,?,?)');
  const mail = {ready: true, sourceKey: 'fixture-source', channelKey: 'fixture-channel'};
  for (const kind of ['source', 'channel']) {
    const hash = createHash('sha256').update(mail[kind+'Key']).digest('hex');
    put.run('keys', kind+':steer-mail', JSON.stringify({hash}));
  }
  const settings = {engineId: '42', engineEpoch: 'e', clientId: 'fixture'};
  const active = {sources: {}, channels: {}};
  for (const [index, [section, key]] of [['sources','steer-mail'],['channels','steer-mail'],['sources','steer-mail-result']].entries()) {
    active[section][key] = {name: key};
    put.run('config', 'rules', JSON.stringify({value: active}));
    const id = randomUUID();
    const request = {...settings, schemaVersion: 1, tenant: 'steer', operationId: id, traceId: id,
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now()+60000).toISOString(),
      payload: {pluginKey: 'steer-mail', bound: true, generation: String(index+1)}};
    const receipts = [];
    await applyBusinessBinding(home, settings, request, (...args) => receipts.push(args), mail);
    assert.equal(receipts.length, 1);
    if (index < 2) {
      assert.equal(receipts[0][0], 'PLUGIN_BINDING_REJECTED');
      assert.equal(receipts[0][2].reason, 'MAIL_HANDLER_UNAVAILABLE');
    } else {
      assert.equal(receipts[0][0], 'PLUGIN_BOUND');
    }
  }
});
