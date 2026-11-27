// 在临时目录启动真实 Autoloop，只监听本机回环。运行参数为上游源码路径。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { observeWorkers } from '../../steer-engine-management/workers.mjs';

if (!process.argv[2]) throw new Error('请传入 Autoloop v1.9.2 源码目录');
const source = resolve(process.argv[2]);
const dir = mkdtempSync(join(tmpdir(), 'steer-unassigned-worker-'));
const load = name => import(pathToFileURL(join(source, name)).href);
let runtime, server;
try {
  process.env.AGENT_AUTOLOOP_HOME = dir;
  process.env.AGENT_AUTOLOOP_RULES = join(dir, 'rules.json');
  writeFileSync(process.env.AGENT_AUTOLOOP_RULES, JSON.stringify({ agents:{}, sources:{}, rules:[], channels:{} }));
  runtime = await load('host/runtime.ts');
  const { serve } = await load('host/http.ts');
  const key = runtime.addKey('worker', 'steer-test-worker');
  server = serve(0, '127.0.0.1', {commit:'bfa6d79'});
  await once(server, 'listening');
  const database = join(dir, 'hub.db');
  assert.equal(observeWorkers(database).length, 0);
  const url = new URL('/v1/work?claim=probe&capacity=0&wait=0', 'http://127.0.0.1:' + server.address().port);
  const denied = await fetch(url);
  assert.equal(denied.ok, false);
  assert.equal(observeWorkers(database).length, 0);
  const accepted = await fetch(url, {headers:{authorization:'Bearer '+key}});
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).job, null);
  const workers = observeWorkers(database);
  assert.equal(workers.length, 1);
  assert.equal(workers[0].key, 'steer-test-worker');
  assert.ok(Number.isFinite(Date.parse(workers[0].lastSeenAt)));
  assert.equal(workers[0].capacity, null);
  console.log('通过：未配置 Agent 的 Worker 首次认证报到后可见；拒绝未认证请求。');
} finally {
  if (server) {server.closeAllConnections(); await new Promise(resolve => server.close(resolve));}
  if (runtime?.db.isOpen) runtime.db.close();
  rmSync(dir, {recursive:true, force:true});
}
