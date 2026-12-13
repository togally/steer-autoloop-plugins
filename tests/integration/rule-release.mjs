// 在独立主目录运行原生引擎，验证文件监听、接单身份、结果和回执的关联。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import { digest, releaseHandler } from '../../steer-engine-management/release.mjs';
import { workerDirectoryHandler } from '../../steer-engine-management/directory-operations.mjs';

const app = resolve(process.argv[2]);
const home = mkdtempSync(join(tmpdir(), 'steer-native-release-'));
const load = (file) => import(pathToFileURL(join(app, file)).href);
let runtime, server;
try {
  process.env.AGENT_AUTOLOOP_HOME = home;
  process.env.AGENT_AUTOLOOP_RULES = join(home, 'rules.json');
  const source = 'steer-application';
  const original = JSON.stringify({
    agents: { review: { name: '审核', worker: 'worker-b', use: 'command', command: ['fixture'] } },
    sources: { [source]: { name: '虚构申请' } },
    channels: { 'steer-mail': { name: '站内待办', answerers: ['fixture-owner'] } },
    rules: [],
  });
  writeFileSync(process.env.AGENT_AUTOLOOP_RULES, original);
  runtime = await load('host/runtime.ts');
  const sourceKey = runtime.addKey('source', source);
  const workers = ['worker-a', 'worker-b'].map((w) => runtime.addKey('worker', w));
  server = (await load('host/http.ts')).serve(0, '127.0.0.1', { commit: 'integration' });
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  writeFileSync(join(home, 'config.json'), JSON.stringify({ url }));
  const messages = [];
  const client = releaseHandler({
    home,
    settings: { engineId: '22', engineEpoch: 'epoch', clientId: 'test' },
    options: { testSourceKey: sourceKey },
    parse: runtime.parseRules,
    engineVersion: 'v1.9.2',
    signal: new AbortController().signal,
    send: async (type, id, payload) => messages.push({ type, id, payload }),
  });
  const base = {
    schemaVersion: 1,
    tenant: 'steer',
    engineId: '22',
    engineEpoch: 'epoch',
    traceId: 'fixture',
    expiresAt: new Date(Date.now() + 120000).toISOString(),
  };
  const rule = {
    name: 'steer-33',
    when: { source, types: ['application.progress'] },
    cwd: home,
    to: 'review',
    prompt: '核验虚构进度',
  };
  const content = Buffer.from(
    JSON.stringify({ bindings: [{ bindingId: '33', agentKey: 'review', workerKey: 'worker-b', rule }] }),
  );
  await client.baseline();
  await client.handle(
    {
      ...base,
      type: 'APPLY_CONFIG',
      operationId: '66',
      payload: {
        releaseId: '66',
        kind: 'RULE',
        generation: '1',
        baseGeneration: '0',
        baseHash: digest(original),
        candidateHash: digest(content),
        contentBase64: content.toString('base64'),
      },
    },
    'down/command',
  );
  assert.deepEqual(
    messages.map((m) => m.type),
    ['CONFIG_BASELINE', 'CONFIG_WRITTEN', 'CONFIG_LOADED'],
  );
  async function call(path, key, payload) {
    const res = await fetch(url + path, {
      method: payload ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    assert.equal(res.status, 200);
    return await res.json();
  }
  for (const [eventId, outcome] of [['77', 'done'], ['78', 'nothing']]) {
    const applicationId = 'QA-' + eventId;
    await client.handle(
      {
        ...base,
        type: 'BUSINESS_EVENT',
        operationId: eventId,
        payload: {
          eventId: eventId,
          releaseId: '66',
          sourceId: source,
          eventType: 'application.progress',
          applicationId: applicationId,
        },
      },
      'down/event',
    );
    assert.equal(messages.at(-1).type, 'EVENT_ACCEPTED', JSON.stringify(messages.at(-1)));
    assert.equal((await call('/v1/work?claim=check-a&capacity=1&wait=0', workers[0])).job, null);
    const { job } = await call('/v1/work?claim=check-b-' + eventId + '&capacity=1&wait=0', workers[1]);
    assert.equal(job.context.events[0].subject, applicationId);
    await call('/v1/runs/' + job.run + '/started', job.token, {});
    await call('/v1/runs/' + job.run + '/result', job.token, {
      outcome: outcome,
      summary: '虚构申请已核验',
    });
    await client.poll();
    const { type, payload } = messages.at(-1);
    assert.equal(type, 'RUN_FACT');
    assert.equal(payload.state, outcome.toUpperCase());
    assert.equal(payload.workerKey, 'worker-b');
    assert.equal(payload.runId, String(job.run));
  }
  // 检查采样来自真实原生 Worker 请求，发布仍须读回真实引擎加载的配置。
  const previousRelease = messages.find(message => message.type === 'CONFIG_LOADED');
  const newAgent = {agentKey:'steer-99', name:'目录验收', workerKey:'worker-b', implementation:'codex',
    maxActive:3, revision:'1', model:'gpt-5.6-luna', effort:'low', createIfMissing:true};
  const newCandidate = Buffer.from(JSON.stringify({
    agent:newAgent,
    bindings:[{bindingId:'33', agentKey:'review', workerKey:'worker-b', rule}],
  }));
  await client.handle({
    ...base, type:'APPLY_CONFIG', operationId:'67',
    payload:{releaseId:'67', kind:'AGENT', generation:'2', baseGeneration:'1',
      baseHash:previousRelease.payload.fileHash, candidateHash:digest(newCandidate),
      contentBase64:newCandidate.toString('base64')},
  }, 'down/command');
  assert.equal(messages.at(-1).type, 'CONFIG_LOADED', JSON.stringify(messages.at(-1)));
  assert.equal(messages.at(-1).id, '67');
  assert.equal(messages.at(-1).payload.agent.model, 'gpt-5.6-luna');
  assert.equal(messages.at(-1).payload.agent.effort, 'low');
  const persisted = JSON.parse(readFileSync(process.env.AGENT_AUTOLOOP_RULES, 'utf8'));
  assert.equal(persisted.agents['steer-99'].worker, 'worker-b');
  assert.equal(persisted.agents['steer-99'].maxActive, 3);
  assert.equal(persisted.agents['steer-99'].model, 'gpt-5.6-luna');
  assert.equal(persisted.agents['steer-99'].effort, 'low');
  const modelProof = runtime.db.prepare("SELECT data FROM projections WHERE collection='config' AND key='rules'").get();
  const loadedAgent = JSON.parse(modelProof.data).value.agents['steer-99'];
  assert.equal(loadedAgent.model, 'gpt-5.6-luna');
  assert.equal(loadedAgent.effort, 'low');
  assert.deepEqual(persisted.agents.review.command, ['fixture']);
  assert.equal(persisted.rules[0].to, 'review');

  // 原生授权按目标资源复用。缺少授权时拒绝，给同一目标授权后才新增规则和来源。
  const declared = 'steer-ext-42';
  const channel = 'steer-mail';
  const extraRule = {
    name: 'steer-34', when: { source: declared, types: ['fixture.ready','fixture.done'] },
    cwd: home, to: 'review', channels: [channel], group: 'fixture-group', parallel: 1,
  };
  const otherRule = {...extraRule, name:'steer-36',when:{source:declared,types:['fixture.more']}};
  const cron = {name:'steer-35', when:{cron:'0 0 29 2 *'}, cwd:home, to:'review', parallel:2};
  const genericCandidate = Buffer.from(JSON.stringify({
    bindings: [
      {bindingId:'33', agentKey:'review', workerKey:'worker-b', rule},
      {bindingId:'34', agentKey:'review', workerKey:'worker-b', rule:extraRule},
      {bindingId:'36', agentKey:'review', workerKey:'worker-b', rule:otherRule},
      {bindingId:'35', agentKey:'review', workerKey:'worker-b', rule:cron},
    ],
    sources: [{key:declared,name:'核验来源'}],
    channelChecks: [channel],
  }));
  const genericBaseHash = messages.at(-1).payload.fileHash;
  const publishGeneric = (id) => client.handle({
    ...base, type:'APPLY_CONFIG', operationId:id,
    payload:{releaseId:id, kind:'RULE', generation:'3', baseGeneration:'2',
      baseHash:genericBaseHash, candidateHash:digest(genericCandidate),
      contentBase64:genericCandidate.toString('base64')},
  }, 'down/command');
  await publishGeneric('68');
  assert.equal(messages.at(-1).payload.reason,'SOURCE_UNAVAILABLE');
  const genericKey = runtime.addKey('source', declared);
  runtime.addKey('channel', channel);
  await client.baseline();
  assert.deepEqual(messages.at(-1).payload.channels,[{key:channel,name:'站内待办'}]);
  await publishGeneric('69');
  assert.equal(messages.at(-1).type,'CONFIG_LOADED',JSON.stringify(messages.at(-1)));
  const expanded = JSON.parse(readFileSync(process.env.AGENT_AUTOLOOP_RULES,'utf8'));
  assert.equal(expanded.sources[declared].name,'核验来源');
  assert.deepEqual(expanded.channels[channel].answerers,['fixture-owner']);
  assert.equal(expanded.rules.length,4);
  const sendGeneric = (id, type) => call('/v1/events', genericKey,
    { id, type, subject:id, summary:'核验原生来源派单' });
  assert.deepEqual((await sendGeneric('fixture-one','fixture.done')).routed,['steer-34']);
  assert.deepEqual((await sendGeneric('fixture-two','fixture.more')).routed,['steer-36']);
  const claim = token => call('/v1/work?claim=' + token + '&capacity=2&wait=0', workers[1]);
  const first = (await claim('shared-first')).job;
  assert.equal(first.context.events[0].subject,'fixture-one');
  assert.equal((await claim('shared-blocked')).job,null);
  await call('/v1/runs/' + first.run + '/started', first.token, {});
  await call('/v1/runs/' + first.run + '/result', first.token, {outcome:'done',summary:'核验完成'});
  const after = (await claim('shared-after')).job;
  assert.equal(after.context.events[0].subject,'fixture-two');
  await call('/v1/runs/' + after.run + '/started', after.token, {});
  await call('/v1/runs/' + after.run + '/result', after.token, {outcome:'done',summary:'核验完成'});

  const raised = JSON.parse(genericCandidate);
  for (const entry of raised.bindings) {
    if (entry.rule.group === 'fixture-group') entry.rule.parallel = 2;
  }
  const bytes = Buffer.from(JSON.stringify(raised));
  await client.handle({
    ...base,type:'APPLY_CONFIG',operationId:'70',
    payload:{releaseId:'70',kind:'RULE',generation:'4',baseGeneration:'3',baseHash:messages.at(-1).payload.fileHash,
      candidateHash:digest(bytes),contentBase64:bytes.toString('base64')},
  },'down/command');
  assert.equal(messages.at(-1).type,'CONFIG_LOADED',JSON.stringify(messages.at(-1)));
  await sendGeneric('fixture-three','fixture.done');
  await sendGeneric('fixture-four','fixture.more');
  assert.equal((await claim('raised-first')).job?.context.events[0].subject,'fixture-three');
  assert.equal((await claim('raised-second')).job?.context.events[0].subject,'fixture-four');

  // 同一受管身份双向切换，核对引擎真正加载的配置。
  for (const gen of [5,6]) {
    const agent = {...newAgent,revision:String(gen)};
    if (gen === 5) {
      delete agent.model;
      delete agent.effort;
      Object.assign(agent,{implementation:'command',commandRef:'policy:minimax/test'});
    }
    const content = Buffer.from(JSON.stringify({...raised,agent}));
    const id = String(100+gen);
    await client.handle({...base,type:'APPLY_CONFIG',operationId:id,
      payload:{releaseId:id,kind:'AGENT',generation:String(gen),baseGeneration:String(gen-1),
        baseHash:messages.at(-1).payload.fileHash,candidateHash:digest(content),
        contentBase64:content.toString('base64')}},'down/command');
    assert.equal(messages.at(-1).type,'CONFIG_LOADED',JSON.stringify(messages.at(-1)));
    const proof = runtime.db.prepare("SELECT data FROM projections WHERE collection='config' AND key='rules'").get();
    const live = JSON.parse(proof.data).value.agents['steer-99'];
    assert.equal(live.use,agent.implementation);
    assert.equal(Boolean(live.command),gen===5);
    assert.equal(live.model,agent.model);
    assert.equal(live.effort,agent.effort);
  }

  // 原生进程已加载外部追加的本机规则，重认仅更新审计基线，不写 rules.json。
  const {fileHash:oldHash,generation} = messages.at(-1).payload;
  const currentConfig = JSON.parse(readFileSync(process.env.AGENT_AUTOLOOP_RULES,'utf8'));
  currentConfig.rules.push({...rule, name:'node-local-maintained'});
  const external = JSON.stringify(currentConfig, null, 2) + '\n';
  writeFileSync(process.env.AGENT_AUTOLOOP_RULES, external);
  let known = false;
  for (let attempt=0; attempt<60; attempt++) {
    const record = runtime.db.prepare("SELECT data FROM projections WHERE collection='config' AND key='rules'").get();
    known = JSON.parse(record.data).value.rules.some(rule => rule.name === 'node-local-maintained');
    if (known) break;
    await delay(100);
  }
  assert.equal(known,true);
  await client.handle({...base, type:'ADOPT_BASELINE', operationId:'76',
    payload:{generation, oldHash}}, 'down/command');
  assert.equal(messages.at(-1).type, 'BASELINE_ADOPTED', JSON.stringify(messages.at(-1)));
  assert.equal(messages.at(-1).payload.newHash, digest(external));
  assert.equal(readFileSync(process.env.AGENT_AUTOLOOP_RULES,'utf8'), external);

  const canonicalRoot = realpathSync(home);
  const newPath = join(canonicalRoot, 'verification', 'worker-folder');
  const directory = workerDirectoryHandler({home, settings:{engineId:'22', engineEpoch:'epoch', clientId:'test'},
    localWorker:'worker-b', roots:[canonicalRoot],
    send:async (type,id,payload) => messages.push({type,id,payload})});
  function directoryCommand(id, op, workerKey, cwd) {
    return {...base, operationId:id, traceId:'986662ef-a438-49f3-abb5-e4146e153831',
      createdAt:new Date().toISOString(), expiresAt:new Date(Date.now() + 60000).toISOString(),
      payload:{op,workerKey,cwd}};
  }
  await directory(directoryCommand('71','CHECK','worker-b',newPath));
  assert.equal(messages.at(-1).payload.result, 'MISSING');
  const create = directoryCommand('72','CREATE','worker-b',newPath);
  create.payload.checkOperationId = '71';
  await directory(create);
  assert.equal(messages.at(-1).payload.result, 'CREATED');
  assert.equal(statSync(newPath).isDirectory(), true);
  await directory(create);
  assert.equal(messages.at(-1).payload.result, 'CREATED');
  await directory(directoryCommand('73','CHECK','worker-b',newPath));
  assert.equal(messages.at(-1).payload.result, 'AVAILABLE');
  await directory(directoryCommand('74','CHECK','worker-a',newPath));
  assert.equal(messages.at(-1).payload.result, 'UNSUPPORTED');
  await directory(directoryCommand('75','CREATE','worker-b','/outside-steer-root'));
  assert.equal(messages.at(-1).payload.result, 'DENIED');
  console.log('新增 Agent 已由原生配置加载，实机目录完成缺失、创建、重复回执、可用及边界验证。');
  console.log('独立原生引擎确认新增来源、多事件、定时、通道及原配置保留，新增来源投递实际匹配，组并行实测 1 和 2。');
  console.log('原生引擎已确认加载；worker-a 未领到，worker-b 接单并回传虚构申请结果。');
} finally {
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  if (runtime?.db.isOpen) runtime.db.close();
  rmSync(home, { recursive: true, force: true });
}
