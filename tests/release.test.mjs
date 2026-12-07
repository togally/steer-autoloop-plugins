import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest, materialize, releaseHandler } from '../steer-engine-management/release.mjs';

const native = {
  sources: { fixture: { name: '测试' } },
  agents: { agent: { name: '代理', worker: 'worker-a', use: 'command', command: ['fixture'] } },
  rules: [{ name: 'existing' }],
};
const b = {
  bindingId: '33',
  agentKey: 'agent',
  workerKey: 'worker-a',
  rule: {
    name: 'steer-33',
    to: 'agent',
    when: { source: 'fixture', types: ['fixture.progress'] },
    cwd: '/tmp',
    prompt: '核验虚构申请',
  },
};
test('规则发布保留本机规则、命令和凭据边界', () => {
  const m = materialize(JSON.stringify(native), [b], [], JSON.parse);
  assert.deepEqual(m.parsed.agents, native.agents);
  assert.deepEqual(m.parsed.rules, [...native.rules, b.rule]);
  for (const invalid of [
    { ...b, workerKey: 'other' },
    { ...b, rule: { ...b.rule, command: ['arbitrary'] } },
    { ...b, bindingId: 'wrong' },
  ])
    assert.throws(() => materialize(JSON.stringify(native), [invalid], [], JSON.parse));
  assert.throws(() => materialize(m.content, [b], [], JSON.parse));
  assert.deepEqual(materialize(m.content, [], [b.rule.name], JSON.parse).parsed.rules, native.rules);
});

test('仅原生配置读回匹配后确认生效，重复发布可读回原回执，外部改动可发现', async () => {
  const home = mkdtempSync(join(tmpdir(), 'steer-release-test-')),
    file = join(home, 'rules.json');
  const original = JSON.stringify(native),
    messages = [];
  writeFileSync(file, original);
  const db = new DatabaseSync(join(home, 'hub.db'));
  db.exec('create table projections(collection text,key text,data text)');
  db.prepare("insert into projections values('config','rules',?)").run(
    JSON.stringify({ version: 1, value: native }),
  );
  const cfg = {
    home,
    settings: { engineId: '1', engineEpoch: 'epoch', clientId: 'cn' },
    engineVersion: 'fixture',
    options: {},
    parse: JSON.parse,
    signal: new AbortController().signal,
    send: async (type, id, payload) => {
      messages.push({ type, payload });
      if (type === 'CONFIG_WRITTEN') {
        assert(!messages.some((x) => x.type === 'CONFIG_LOADED'));
        db.prepare('update projections set data=?').run(
          JSON.stringify({ version: 7, value: JSON.parse(readFileSync(file)) }),
        );
      }
    },
  };
  const content = Buffer.from(JSON.stringify({ bindings: [b] }));
  const command = {
    type: 'APPLY_CONFIG',
    engineId: '1',
    engineEpoch: 'epoch',
    tenant: 'steer',
    schemaVersion: 1,
    operationId: '44',
    traceId: 'trace',
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    payload: {
      releaseId: '44',
      kind: 'RULE',
      generation: '1',
      baseGeneration: '0',
      baseHash: digest(original),
      candidateHash: digest(content),
      contentBase64: content.toString('base64'),
    },
  };
  try {
    await releaseHandler(cfg).handle(command, 'down/command');
    assert.deepEqual(
      messages.map((m) => m.type),
      ['CONFIG_WRITTEN', 'CONFIG_LOADED'],
    );
    assert.equal(messages[1].payload.proofSeq, '7');
    await releaseHandler(cfg).handle(command, 'down/command');
    assert.equal(messages.at(-1).type, 'CONFIG_LOADED');
    writeFileSync(file, original);
    await releaseHandler(cfg).handle(command, 'down/command');
    assert.equal(messages.at(-1).type, 'CONFIG_REJECTED');
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
