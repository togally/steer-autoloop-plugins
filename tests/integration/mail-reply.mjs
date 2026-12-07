// 独立引擎、临时数据库和测试身份，模拟重复投递并验证原生提问与续办。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mailHandler } from '../../steer-engine-management/mail.mjs';

const app = resolve(process.argv[2]);
const home = mkdtempSync(join(tmpdir(), 'steer-native-mail-'));
const load = (file) => import(pathToFileURL(join(app, file)).href);
let runtime, server;
try {
  process.env.AGENT_AUTOLOOP_HOME = home;
  process.env.AGENT_AUTOLOOP_RULES = join(home, 'rules.json');
  const rule = JSON.parse(readFileSync(new URL('../../examples/mail-triage-rule.json', import.meta.url)));
  rule.cwd = home;
  writeFileSync(
    process.env.AGENT_AUTOLOOP_RULES,
    JSON.stringify({
      agents: { codex: { name: '分诊', worker: 'worker-b', use: 'command', command: ['fixture'] } },
      sources: { 'steer-mail': { name: '邮箱' }, 'steer-mail-result': { name: '草稿' } },
      channels: { 'steer-mail': { name: '待办' } },
      rules: [rule],
    }),
  );
  runtime = await load('host/runtime.ts');
  const sourceKey = runtime.addKey('source', 'steer-mail');
  const channelKey = runtime.addKey('channel', 'steer-mail');
  const workerKey = runtime.addKey('worker', 'worker-b');
  server = (await load('host/http.ts')).serve(0, '127.0.0.1', { commit: 'mail-integration' });
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  writeFileSync(join(home, 'config.json'), JSON.stringify({ url }));
  const messages = [];
  const handle = mailHandler({
    home,
    settings: { engineId: '22', engineEpoch: 'epoch', clientId: 'test' },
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
  await handle(answer, 'down/command');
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
  console.log('邮件重投只产生一次分诊；测试用户作答后原生 Worker 续办一次，完整草稿按原卡回传。');
} finally {
  if (server) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
  if (runtime?.db.isOpen) runtime.db.close();
  rmSync(home, { recursive: true, force: true });
}
