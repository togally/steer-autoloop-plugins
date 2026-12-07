// 在独立主目录运行原生引擎，验证文件监听、接单身份、结果和回执的关联。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { digest, releaseHandler } from '../../steer-engine-management/release.mjs';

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
  console.log('原生引擎已确认加载；worker-a 未领到，worker-b 接单并回传虚构申请结果。');
} finally {
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  if (runtime?.db.isOpen) runtime.db.close();
  rmSync(home, { recursive: true, force: true });
}
