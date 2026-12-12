// 独立引擎、临时数据库和测试身份，模拟重复投递并验证原生提问与续办。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mailHandler } from '../../steer-engine-management/mail.mjs';
import { prepareMail } from '../../steer-engine-management/mail-preparation.mjs';
import { applyBusinessBinding } from '../../steer-engine-management/business-bindings.mjs';

const app = resolve(process.argv[2]);
const home = mkdtempSync(join(tmpdir(), 'steer-native-mail-'));
const load = (file) => import(pathToFileURL(join(app, file)).href);
let runtime, server;
try {
  process.env.AGENT_AUTOLOOP_HOME = home;
  process.env.AGENT_AUTOLOOP_RULES = join(home, 'rules.json');
  const rule = JSON.parse(readFileSync(new URL('../../examples/mail-triage-rule.json', import.meta.url)));
  rule.name = process.argv[3] ?? rule.name;
  rule.cwd = home;
  const rulesPath = process.env.AGENT_AUTOLOOP_RULES;
  const existing = {
    agents: { codex: { name: '分诊', worker: 'worker-b', use: 'command', command: ['fixture'] } },
    sources: { 'fixture-source': {name:'已有来源'} },
    rules: [{name:'fixture-existing',to:'codex',cwd:home,when:{source:'fixture-source',types:['fixture.event']},prompt:'已有规则'}],
  };
  writeFileSync(rulesPath,JSON.stringify(existing));
  const configPath = join(home,'config.json');
  const config = {url:'http://127.0.0.1:3350',hub:{listen:'127.0.0.1:3350'}};
  writeFileSync(configPath,JSON.stringify(config));
  runtime = await load('host/runtime.ts');
  const state = join(home,'steer-node');
  mkdirSync(state);
  const journal = join(state,'release-state.json');
  writeFileSync(journal,JSON.stringify({pending:{generation:'1'}}));
  assert.throws(()=>prepareMail(home,runtime),/待确认的规则发布/);
  assert.equal(readFileSync(rulesPath,'utf8'),JSON.stringify(existing));
  rmSync(journal);

  delete process.env.STEER_MAIL_SOURCE_KEY;
  delete process.env.STEER_MAIL_CHANNEL_KEY;
  const {sourceKey,channelKey} = prepareMail(home,runtime);
  const credentialFile = join(home,'steer-mail-credentials.json');
  assert.equal(statSync(credentialFile).mode & 0o777,0o600);
  const prepared = JSON.parse(readFileSync(rulesPath,'utf8'));
  assert.deepEqual(prepared.agents,existing.agents);
  assert.deepEqual(prepared.rules,existing.rules);
  assert.deepEqual(prepared.sources['fixture-source'],existing.sources['fixture-source']);
  assert.ok(runtime.rules.sources['steer-mail-result']);
  assert.equal(runtime.whose('source',sourceKey),'steer-mail');
  assert.equal(runtime.whose('channel',channelKey),'steer-mail');
  const configText = readFileSync(configPath,'utf8');
  assert.equal(configText,JSON.stringify(config));
  const raw = readFileSync(rulesPath,'utf8');
  assert.deepEqual(prepareMail(home,runtime),{sourceKey,channelKey});
  assert.equal(readFileSync(rulesPath,'utf8'),raw);

  rmSync(credentialFile);
  process.env.STEER_MAIL_SOURCE_KEY = 'm'.repeat(43);
  process.env.STEER_MAIL_CHANNEL_KEY = channelKey;
  assert.throws(()=>prepareMail(home,runtime),/与原生授权不符/);
  assert.equal(runtime.whose('source',sourceKey),'steer-mail');
  process.env.STEER_MAIL_SOURCE_KEY = sourceKey;
  assert.deepEqual(prepareMail(home,runtime),{sourceKey,channelKey});
  delete process.env.STEER_MAIL_SOURCE_KEY;
  delete process.env.STEER_MAIL_CHANNEL_KEY;
  assert.deepEqual(prepareMail(home,runtime),{sourceKey,channelKey});

  const settings = {engineId:'22',engineEpoch:'epoch',clientId:'test'};
  const op = crypto.randomUUID();
  const receipts = [];
  await applyBusinessBinding(home,settings,{...settings,schemaVersion:1,tenant:'steer',operationId:op,traceId:op,
    createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString(),
    payload:{pluginKey:'steer-mail',bound:true,generation:'1'}}, (...args)=>receipts.push(args),
  {ready:true,sourceKey,channelKey});
  assert.equal(receipts[0][0],'PLUGIN_BOUND');

  prepared.rules.push(rule);
  writeFileSync(rulesPath,JSON.stringify(prepared));
  assert.deepEqual(runtime.reloadRules(),{});
  const workerKey = runtime.addKey('worker', 'worker-b');
  server = (await load('host/http.ts')).serve(0, '127.0.0.1', { commit: 'mail-integration' });
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  writeFileSync(join(home, 'config.json'), JSON.stringify({ url }));
  const messages = [];
  const handle = mailHandler({
    home,
    settings,
    sourceKey,
    channelKey,
    signal: new AbortController().signal,
    send: async (type, id, payload, traceId) => messages.push({ type, id, payload, traceId }),
  });
  async function call(path, key, payload) {
    const res = await fetch(url + path, {
      method: payload ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const result = await res.json();
    assert.equal(res.status, 200, JSON.stringify(result));
    return result;
  }
  let claim = 0;
  const take = async () => (await call('/v1/work?capacity=1&wait=0&claim=mail-' + ++claim, workerKey)).job;
  const eventId = crypto.randomUUID(),
    traceId = crypto.randomUUID();
  const base = {
    schemaVersion: 1,
    tenant: 'steer',
    engineId: '22',
    engineEpoch: 'epoch',
    traceId,
    operationId: eventId,
    expiresAt: new Date(Date.now() + 120000).toISOString(),
  };
  const mail = {
    ...base,
    type: 'MAIL_RECEIVED',
    payload: { eventId, subject: '交付安排', sender: 'fixture@example.test', body: '请确认交付安排' },
  };
  await handle(mail, 'down/event');
  const first = await take();
  assert.equal(first.context.events[0].subject, eventId);
  await call('/v1/runs/' + first.run + '/result', first.token, {
    outcome: 'done',
    summary: '需要回复',
    notice: [{title: '收到交付邮件', text: '本次来信还需要确认是否起草回复。'}],
    ask: [
      {
        title: '交付安排',
        text: '是否起草？',
        options: ['帮我起草回复', '无需回复'],
        recommend: 0,
        about: '交付安排',
      },
    ],
  });
  await handle(mail, 'down/event');
  const card = messages.at(-1);
  assert.equal(card?.type, 'MAIL_CARD');
  assert.equal(card.payload.runId, String(first.run));
  await handle(mail, 'down/event');
  assert.deepEqual(messages.at(-1), card);
  assert.equal(await take(), null);
  const stored = {
    ...base, type: 'MAIL_CARD_STORED',
    payload: {eventId, cardId: card.payload.cardId, version: card.payload.version},
  };
  await handle(stored, 'down/command');
  const delivered = messages.at(-1);
  assert.equal(delivered.type, 'MAIL_DELIVERED');
  // 丢弃首份原生回执后重发平台存妥命令，仍只登记同一送达且不会多派一次任务。
  await handle(stored, 'down/command');
  assert.deepEqual(messages.at(-1), delivered);
  const nativeDelivery = runtime.db.prepare(
    "SELECT data FROM projections WHERE collection='deliveries' AND key=?",
  ).get(card.payload.cardId + ':steer-mail');
  assert.equal(JSON.parse(nativeDelivery.data).ref, 'steer-mail-' + eventId + '-' + card.payload.cardId);
  assert.equal(await take(), null);
  const answer = {
    ...base,
    type: 'MAIL_ANSWER',
    payload: {
      eventId,
      cardId: card.payload.cardId,
      version: card.payload.version,
      choice: 0,
      by: 'test-owner',
      requestId: crypto.randomUUID(),
    },
  };
  await assert.rejects(
    handle({ ...answer, payload: { ...answer.payload, cardId: '99999' } }, 'down/command'),
  );
  await handle(answer, 'down/command');
  const accepted = messages.at(-1);
  assert.equal(accepted.type, 'MAIL_ANSWERED');
  await handle(answer, 'down/command');
  assert.deepEqual(messages.at(-1), accepted);
  const second = await take();
  assert.equal(second.context.answers.length, 1);
  const body = '您好，已收到交付安排，时间核实后回复。';
  await call('/v1/runs/' + second.run + '/result', second.token, {
    outcome: 'done',
    summary: '草稿已完成',
    events: [
      {
        id: eventId + '-draft',
        type: 'mail.reply.drafted',
        subject: eventId,
        summary: '回复草稿',
        detail: body,
      },
    ],
  });
  await handle(answer, 'down/command');
  const draft = messages.at(-1);
  assert.equal(draft?.type, 'MAIL_DRAFT');
  assert.equal(draft.payload.body, body);
  assert.equal(draft.payload.runId, String(second.run));
  assert.equal(draft.payload.workerKey, 'worker-b');
  await handle(answer, 'down/command');
  assert.deepEqual(messages.at(-1), draft);
  assert.equal(await take(), null);

  async function receive(subject, body) {
    const id = crypto.randomUUID();
    const event = {...mail, operationId: id, traceId: crypto.randomUUID(),
      payload: {eventId: id, subject, sender: 'fixture@example.test', body}};
    await handle(event, 'down/event');
    const job = await take();
    assert.equal(job.context.events[0].subject, id);
    return {id, event, job};
  }

  for (const [choice, decisionDate, missing] of [[0, null, false], [1, '2027-01-15', false], [0, null, true]]) {
    const {id, event, job} = await receive('确认交付', '请确认能否按原计划于周五交付');
    await call('/v1/runs/' + job.run + '/result', job.token, {
      outcome: 'done', summary: '需要确认日期',
      ask: [{title: '确认交付安排', text: '原计划周五交付。',
        options: ['确认按期交付', '提出改期'], about: '待办：' + id}],
    });
    await handle(event, 'down/event');
    const ask = messages.at(-1);
    assert.equal(ask.type, 'MAIL_CARD');
    const decision = {
      ...event, type: 'MAIL_ANSWER',
      payload: {eventId: id, cardId: ask.payload.cardId, version: ask.payload.version,
        choice, by: 'test-owner', decisionDate, requestId: crypto.randomUUID()},
    };
    if (decisionDate) {
      await assert.rejects(handle({...decision, payload: {...decision.payload, decisionDate: null}}, 'down/command'));
      await assert.rejects(handle({...decision, payload: {...decision.payload, decisionDate: '2027-02-29'}}, 'down/command'));
    }
    await handle(decision, 'down/command');
    const acknowledged = messages.at(-1);
    assert.equal(acknowledged.type, 'MAIL_ANSWERED');
    assert.equal(acknowledged.payload.requestId, decision.payload.requestId);
    await handle(decision, 'down/command');
    assert.deepEqual(messages.at(-1), acknowledged);
    if (decisionDate) {
      await assert.rejects(handle({...decision, payload: {...decision.payload, decisionDate: '2027-01-16'}}, 'down/command'));
    }
    const continuation = await take();
    assert.equal(continuation.context.answers.length, 1);
    assert.equal(continuation.context.answers[0].choice, choice);
    assert.equal(continuation.context.answers[0].text, decisionDate);
    const body = decisionDate ? '您好，建议将交付改至 ' + decisionDate + '。' : '您好，确认周五按原计划交付。';
    await call('/v1/runs/' + continuation.run + '/result', continuation.token, {
      outcome: 'done', summary: '处理结束',
      events: missing ? [] : [{id: id + '-draft', type: 'mail.reply.drafted', subject: id, detail: body}],
    });
    await handle(decision, 'down/command');
    const final = messages.at(-1);
    assert.equal(final.type, missing ? 'MAIL_FAILED' : 'MAIL_DRAFT');
    assert.equal(final.payload.runId, String(continuation.run));
    if (missing) assert.equal(final.payload.reason, 'MISSING_DRAFT');
    else assert.equal(final.payload.body, body);
    await handle(decision, 'down/command');
    assert.deepEqual(messages.at(-1), final);
    assert.equal(await take(), null);
  }

  const {channels: _mailChannel, ...notificationRule} = rule;
  writeFileSync(rulesPath,JSON.stringify({...prepared,rules:[notificationRule]}));
  assert.deepEqual(runtime.reloadRules(),{});
  const notifications = [];
  for (const [title, flags] of [
    ['验收归档', { fyi: true }],
    ['物流更新', { fyi: true }],
    ['确认活动时间地点', {}],
  ]) {
    const notice = await receive(title,'虚构通知内容');
    await call('/v1/runs/' + notice.job.run + '/result', notice.job.token, {
      outcome:'done',summary:title,notice:[{title,text:'虚构通知内容',...flags}],
    });
    notifications.push(notice);
  }
  const readback = mailHandler({home,settings,sourceKey:'无权再次入站的测试凭据',signal:new AbortController().signal,
    send:async (type,id,payload,traceId)=>messages.push({type,id,payload,traceId})});
  const beforeReplay = runtime.db.prepare('SELECT count(*) AS count FROM facts').get().count;
  for (const notice of notifications) {
    await readback(notice.event,'down/event');
    const notification = messages.at(-1);
    assert.equal(notification.type,'MAIL_NOTICE');
    assert.equal(notification.payload.runId,String(notice.job.run));
    assert.equal(notification.payload.workerKey,'worker-b');
    assert.equal(notification.payload.summary,'虚构通知内容');
    assert.equal(notification.payload.options,undefined);
    await readback(notice.event,'down/event');
    assert.deepEqual(messages.at(-1),notification);
  }
  assert.equal(runtime.db.prepare('SELECT count(*) AS count FROM facts').get().count,beforeReplay);

  writeFileSync(rulesPath,JSON.stringify({...prepared,rules:[{...notificationRule,tell:'never'}]}));
  assert.deepEqual(runtime.reloadRules(),{});
  const quiet = await receive('静默提醒','虚构通知内容');
  await call('/v1/runs/' + quiet.job.run + '/result',quiet.job.token,{
    outcome:'done',notice:[{title:'静默提醒',text:'虚构通知内容'}],
  });
  await handle(quiet.event,'down/event');
  assert.equal(messages.at(-1).type,'MAIL_IGNORED');
  writeFileSync(rulesPath,JSON.stringify({...prepared,rules:[notificationRule]}));
  assert.deepEqual(runtime.reloadRules(),{});

  const needsChannel = await receive('待办通道缺失','虚构待办内容');
  await call('/v1/runs/' + needsChannel.job.run + '/result',needsChannel.job.token,{
    outcome:'done',ask:[{title:'需要确认',text:'请选择',options:['确认','不确认'],about:'虚构待办'}],
  });
  await handle(needsChannel.event,'down/event');
  const failure = messages.at(-1);
  assert.equal(failure.type,'MAIL_FAILED');
  assert.equal(failure.payload.reason,'CHANNEL_NOT_CONFIGURED');
  assert.equal(failure.payload.runId,String(needsChannel.job.run));
  const undelivered = runtime.db.prepare('SELECT id,version FROM cards WHERE run_id=?').get(needsChannel.job.run);
  const undeliveredPayload = {eventId:needsChannel.id,cardId:String(undelivered.id),version:undelivered.version};
  await handle({...needsChannel.event,type:'MAIL_CARD_STORED',payload:undeliveredPayload},'down/command');
  assert.equal(messages.at(-1).payload.reason,'CHANNEL_NOT_CONFIGURED');
  await handle({...needsChannel.event,type:'MAIL_ANSWER',payload:{...undeliveredPayload,choice:0,by:'fixture',
    requestId:crypto.randomUUID()}},'down/command');
  assert.equal(messages.at(-1).payload.reason,'CHANNEL_NOT_CONFIGURED');
  assert.equal(runtime.db.prepare('SELECT count(*) AS count FROM deliveries WHERE card_id=?').get(undelivered.id).count,0);
  assert.equal(await take(),null);
  const ignored = await receive('无关来信', '无关示例');
  await call('/v1/runs/' + ignored.job.run + '/result', ignored.job.token, {outcome: 'nothing'});
  await handle(ignored.event, 'down/event');
  assert.equal(messages.at(-1).type, 'MAIL_IGNORED');
  const stopped = await receive('中断处理', '模拟任务停止');
  await call('/v1/runs/' + stopped.job.run + '/result', stopped.job.token, {outcome: 'cancelled'});
  await handle(stopped.event, 'down/event');
  assert.equal(messages.at(-1).type, 'MAIL_FAILED');
  assert.equal(messages.at(-1).payload.reason, 'EXECUTION_STOPPED');
  assert.equal(await take(), null);

  const modelFailure = await receive('模型失败后等待重试', '虚构模型返回出错');
  await call('/v1/runs/' + modelFailure.job.run + '/result', modelFailure.job.token, {
    outcome: 'failed', error: '隔离模型不可用',
  });
  const recorded = messages.length;
  await handle(modelFailure.event, 'down/event');
  assert.equal(messages.length, recorded, '原生重试期间不能伪造决定或草稿');
  runtime.execute('cancel', [modelFailure.job.run]);
  await handle(modelFailure.event, 'down/event');
  assert.equal(messages.at(-1).type, 'MAIL_FAILED');
  assert.equal(messages.at(-1).payload.reason, 'EXECUTION_STOPPED');
  assert.equal(await take(), null);
  const {parallel:_parallel,...mergedRule} = notificationRule;
  writeFileSync(rulesPath,JSON.stringify({...prepared,rules:[mergedRule]}));
  assert.deepEqual(runtime.reloadRules(),{});
  const combined = Array.from({length:2},()=>{
    const id = crypto.randomUUID();
    return {...mail,operationId:id,traceId:crypto.randomUUID(),payload:{...mail.payload,eventId:id}};
  });
  for (const event of combined) await handle(event,'down/event');
  const merged = await take();
  assert.equal(merged.context.events.length,2);
  await call('/v1/runs/' + merged.run + '/result',merged.token,{
    outcome:'done',notice:[{title:'混合通知',text:'不能归给单封信',fyi:true}],
  });
  const beforeMixed = messages.length;
  for (const event of combined) await handle(event,'down/event');
  assert.equal(messages.length,beforeMixed);
  const activeRules = JSON.parse(readFileSync(process.env.AGENT_AUTOLOOP_RULES));
  writeFileSync(process.env.AGENT_AUTOLOOP_RULES, JSON.stringify({...activeRules, rules: []}));
  assert.equal(runtime.reloadRules().problem, undefined);
  const unmatched = crypto.randomUUID();
  await handle({...mail, operationId: unmatched, traceId: crypto.randomUUID(),
    payload: {...mail.payload, eventId: unmatched}}, 'down/event');
  assert.equal(messages.at(-1).type, 'MAIL_IGNORED');
  assert.equal(messages.at(-1).payload.runId, undefined);
  assert.equal(await take(), null);
  console.log('原生验证覆盖提问续办、通知无通道回放、缺通道明确失败、混合输入隔离及无新增运行。');
} finally {
  if (server) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
  if (runtime?.db.isOpen) runtime.db.close();
  rmSync(home, { recursive: true, force: true });
}
