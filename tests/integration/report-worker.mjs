// 输入上游源码目录以及准备好的隔离 TLS Broker 配置，在随机目录启动真实引擎。
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve, join} from 'node:path';
import {pathToFileURL} from 'node:url';

const appHome = resolve(process.argv[2]);
const home = mkdtempSync(join(tmpdir(), 'steer-status-fixture-'));
const stop = new AbortController();
let server, runtime, reporting;
try {
  process.env.AGENT_AUTOLOOP_HOME = home;
  process.env.AGENT_AUTOLOOP_RULES = join(home, 'rules.json');
  writeFileSync(process.env.AGENT_AUTOLOOP_RULES, JSON.stringify({agents:{},sources:{},rules:[],channels:{}}));
  mkdirSync(join(home,'plugins'));
  symlinkSync(resolve(import.meta.dirname, '../../steer-engine-management'), join(home,'plugins/steer-engine-management'));
  const load = path => import(pathToFileURL(join(appHome,path)).href);
  runtime = await load('host/runtime.ts');
  const {serve} = await load('host/http.ts');
  const {loadChannel} = await load('host/channels.ts');
  server = serve(0,'127.0.0.1',{commit:'integration'});
  await once(server,'listening');
  const worker = 'steer-test-worker';
  const token = runtime.addKey('worker', worker);
  const url = new URL('/v1/work?claim=probe&capacity=0&wait=0','http://127.0.0.1:'+server.address().port);
  const since = Date.now();
  const response = await fetch(url,{headers:{authorization:'Bearer '+token}});
  assert.equal(response.status,200);
  const plugin = await loadChannel('steer-engine-management');
  const options = {appHome, brokerAddress:process.env.TEST_BROKER_ADDRESS, engineId:process.env.TEST_ENGINE_ID,
    clientId:process.env.TEST_CLIENT_ID, engineEpoch:process.env.TEST_ENGINE_EPOCH};
  reporting = plugin({options, signal:stop.signal, log:console.error});
  // 等待管理员 HTTP 读回本次 Worker，避免仅凭 PUBACK 判定业务成功。
  const check = async () => {
    const until = Date.now()+45000;
    while (Date.now()<until) {
      const result = await new Promise((accept,reject) => {
        http.get(process.env.TEST_WORKERS_URL,{headers:{host:process.env.TEST_CONSOLE_HOST,
          cookie:process.env.TEST_SESSION_COOKIE,'x-axis-tenant':'steer'}},async response => {
          try {
            assert.equal(response.statusCode,200);
            const chunks = [];
            for await (const chunk of response) chunks.push(chunk);
            accept(JSON.parse(Buffer.concat(chunks)));
          } catch (error) {reject(error);}
        }).on('error',reject);
      });
      const found = result.items.find(row => row.workerKey === worker);
      if (found?.engineId === options.engineId && Date.parse(found.lastSeenAt) >= since &&
        found.state === 'ONLINE' && found.capacity === null) return;
      await new Promise(r => setTimeout(r,400));
    }
    throw new Error('超时：管理 API 未返回本次 Worker');
  };
  await Promise.race([check(), reporting.then(() => {throw new Error('上报插件提前退出');})]);
  console.log('已通过原生插件加载、认证报到、MQTT 和管理 API 读回 Worker');
} finally {
  stop.abort();
  try {await reporting;} finally {
    if (server) {server.closeAllConnections(); await new Promise(r=>server.close(r));}
    if (runtime?.db.isOpen) runtime.db.close();
    rmSync(home,{recursive:true,force:true});
  }
}
