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

test('新增来源只复用目标身份凭据；保留原通道和来源并拒绝冲突', () => {
  const channel = { name: '站内待办', answerers: ['existing-owner'] };
  const next = { ...b, rule: { ...b.rule, channels: ['steer-mail'],
    when: { source: 'steer-ext-42', types: ['test.done', 'test.ready'] } } };
  const original = { ...native, channels: { 'steer-mail': channel } };
  const options = {
    sources: [{ key: 'steer-ext-42', name: '外部业务插件' }],
    channelChecks: ['steer-mail'],
    authorized: (kind, key) => ['source:steer-ext-42', 'channel:steer-mail'].includes(kind + ':' + key),
  };
  const result = materialize(JSON.stringify(original), [next], [], JSON.parse, undefined, undefined, options);
  assert.deepEqual(result.parsed.sources, { ...native.sources, 'steer-ext-42': { name: '外部业务插件' } });
  assert.deepEqual(result.parsed.channels['steer-mail'], channel);
  assert.throws(() => materialize(JSON.stringify(original), [next], [], JSON.parse, undefined, undefined,
    { ...options, authorized: () => false }), /SOURCE_UNAVAILABLE/);
  assert.throws(() => materialize(JSON.stringify(original), [next], [], JSON.parse, undefined, undefined,
    { ...options, authorized: (kind) => kind === 'source' }), /CHANNEL_UNAVAILABLE/);
  assert.throws(() => materialize(JSON.stringify({ ...original,
    sources: { ...native.sources, 'steer-ext-42': { name: '其他方式', adapter: '/existing' } },
  }), [next], [], JSON.parse, undefined, undefined, options), /SOURCE_CONFLICT/);
  assert.deepEqual(materialize(result.content, [], result.names, JSON.parse).parsed.sources, result.parsed.sources);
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

test('Codex 发布先在目标 Worker 试跑，失败时保留规则和发布代次', async () => {
  const home = mkdtempSync(join(tmpdir(), 'steer-release-codex-'));
  const file = join(home,'rules.json');
  const original = JSON.stringify(native);
  const db = new DatabaseSync(join(home,'hub.db'));
  const receipts = [];
  let result = 'CODEX_MODEL_UNAVAILABLE';
  let probes = 0;
  try {
    writeFileSync(file,original);
    db.exec('CREATE TABLE projections(collection TEXT,key TEXT,data TEXT); CREATE TABLE seen(kind TEXT,name TEXT,seen_at TEXT);');
    db.prepare("INSERT INTO projections VALUES('config','rules',?)").run(JSON.stringify({version:1,value:native}));
    db.prepare("INSERT INTO seen VALUES('worker','worker-a',?)").run(new Date().toISOString());
    const payload = Buffer.from(JSON.stringify({bindings:[],agent:{
      agentKey:'steer-12',workerKey:'worker-a',name:'分诊',implementation:'codex',
      maxActive:1,createIfMissing:true,model:'gpt-5.6-luna',effort:'medium',
    }}));
    const handler = releaseHandler({home,options:{},settings:{engineId:'1',engineEpoch:'epoch',clientId:'cn'},
      engineVersion:'fixture',signal:new AbortController().signal,parse:JSON.parse,
      checkCodex:async (worker,selection)=>{
        probes++;
        assert.equal(worker,'worker-a');
        assert.deepEqual(selection,{model:'gpt-5.6-luna',effort:'medium'});
        assert.equal(readFileSync(file,'utf8'),original);
        return result;
      },
      send:async (type,id,body)=>{
        receipts.push({type,body});
        if (type === 'CONFIG_WRITTEN') db.prepare('UPDATE projections SET data=?')
          .run(JSON.stringify({version:2,value:JSON.parse(readFileSync(file))}));
      },
    });
    const command = {type:'APPLY_CONFIG',schemaVersion:1,tenant:'steer',engineId:'1',engineEpoch:'epoch',
      operationId:'44',traceId:'trace',expiresAt:new Date(Date.now()+60000).toISOString(),
      payload:{releaseId:'44',kind:'AGENT',generation:'1',baseGeneration:'0',baseHash:digest(original),
        candidateHash:digest(payload),contentBase64:payload.toString('base64')}};
    await handler.handle(command,'down/command');
    assert.equal(receipts.at(-1).type,'CONFIG_REJECTED');
    assert.equal(receipts.at(-1).body.reason,'CODEX_MODEL_UNAVAILABLE');
    assert.equal(readFileSync(file,'utf8'),original);
    result = 'OK';
    await handler.handle(command,'down/command');
    await handler.handle(command,'down/command');
    assert.equal(probes,2);
    assert.equal(receipts.at(-1).type,'CONFIG_LOADED');
    assert.equal(receipts.at(-1).body.agent.model,'gpt-5.6-luna');
  } finally {
    db.close();
    rmSync(home,{recursive:true,force:true});
  }
});
