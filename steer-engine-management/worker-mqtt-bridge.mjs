// 本机原生 Autoloop Worker 仍用原生协议。跨机请求只能由本 Worker MQTT 连接发出。
import {createServer} from 'node:http';
import {randomUUID,timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {MAX_PACKET,requestClient,runtimeEnvelope,runtimeQuery,workerTopics} from './worker-mqtt-transport.mjs';

import { checkWorkerCodex } from './codex-model-check.mjs';

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LOCAL_STATE = 'steer-node/worker-mqtt-loopback.json';
const reply = (res,status,body) => res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'})
  .end(JSON.stringify(body));

export function currentWorkerBridge(home, workerKey, engineId) {
  try {
    const {origin,key,engineId:target,pid} = JSON.parse(readFileSync(join(home,LOCAL_STATE),'utf8'));
    const matches = key === workerKey && target === engineId && /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin) &&
      Number.isSafeInteger(pid) && pid > 0;
    if (matches) {process.kill(pid,0);return origin;}
  } catch {}
  throw new Error('本机 Worker MQTT 桥尚未运行');
}

async function smallBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_PACKET) throw new Error('请求过大');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function startWorkerMqttBridge({home,config,signal,log}) {
  const connection = config.steerMqtt;
  if (!connection) return;
  const worker = config.worker;
  if (config.url !== 'http://127.0.0.1' || worker?.name !== connection.workerKey ||
      typeof worker.key !== 'string' || !TOKEN.test(worker.key) || !connection.clientId ||
      !connection.password || connection.username !== 'steer-managed-'+connection.clientId) {
    throw new Error('Worker MQTT 本机配置无效');
  }
  const topics = workerTopics(connection.engineId,connection.workerKey);
  const checks = new Map();
  const rpc = requestClient(connection,topics,{signal,log:code=>log('Worker MQTT '+code),
    async onCommand(message) {
      const expires = Date.parse(message.expiresAt);
      if (!(expires > Date.now() && expires <= Date.now()+110000) || signal.aborted) return;
      for (const [id,job] of checks) if (job.expires <= Date.now()) checks.delete(id);
      const earlier = checks.get(message.requestId);
      if (earlier) return earlier.result;
      if (checks.size >= 32) return 'CODEX_CHECK_UNAVAILABLE';
      const result = checkWorkerCodex(home,{model:message.model,effort:message.effort});
      checks.set(message.requestId,{expires,result});
      return result;
    },
  });
  const descriptor = join(home,LOCAL_STATE);
  const incarnation = randomUUID();
  let updated = 0;
  let origin;
  let probeTimer;
  let probing = false;
  function writeDescriptor(authenticatedAt) {
    const temp = descriptor + '.' + incarnation;
    writeFileSync(temp,JSON.stringify({origin,key:worker.name,engineId:connection.engineId,
      pid:process.pid,authenticatedAt}),{mode:0o600});
    renameSync(temp,descriptor);
  }
  function authenticated() {
    const now = Date.now();
    if (now-updated <= 10000) return;
    try {
      writeDescriptor(new Date(now).toISOString());
      updated = now;
      clearInterval(probeTimer);
    } catch (error) {log('Worker MQTT 状态写入失败 '+error.code);}
  }
  async function probe() {
    if (signal.aborted || updated || probing || !rpc.ready()) return;
    probing = true;
    try {
      // 首次普通 long poll 可能在空队列中等待 50 秒。快速验证走同一原生鉴权和心跳入口。
      const query = '/v1/work?' + new URLSearchParams({claim:'steer-ready-'+incarnation,capacity:'0',wait:'0'});
      const {packet} = runtimeEnvelope('GET',query);
      const response = await rpc.request(packet,{timeout:8000,signal});
      if (response?.type === 'WORKER_RPC_RESULT' && response.status === 200 && response.payload?.job === null) {
        authenticated();
      }
    } finally {probing = false;}
  }
  const server = createServer(async(req,res)=>{
    const kind = runtimeQuery(req.method,req.url);
    if (!kind) return reply(res,404,{error:'Worker MQTT 桥没有此操作'});
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token || !TOKEN.test(token) ||
        (kind !== 'run' && !timingSafeEqual(Buffer.from(worker.key),Buffer.from(token)))) {
      return reply(res,401,{error:'需要本机 Worker 密钥'});
    }
    let payload;
    if (req.method === 'POST') {
      try {payload = await smallBody(req);} catch {return reply(res,400,{error:'Worker 请求正文无效'});}
    }
    const cancel = new AbortController();
    res.once('close',()=>cancel.abort());
    const {packet,timeout} = runtimeEnvelope(req.method,req.url,{payload,...(kind === 'run' && {token})});
    const answer = await rpc.request(packet,{timeout,signal:cancel.signal});
    if (cancel.signal.aborted) return;
    if (answer?.type !== 'WORKER_RPC_RESULT' || !Number.isInteger(answer.status) ||
        answer.status < 200 || answer.status > 599) return reply(res,503,{error:'Worker MQTT 通道未就绪'});
    if (kind === 'work' && answer.status === 200) authenticated();
    reply(res,answer.status,answer.payload);
  });
  const stop = () => {
    clearInterval(probeTimer);
    server.close();
    server.closeAllConnections();
    try {rmSync(descriptor,{force:true});} catch {}
  };
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    origin = 'http://127.0.0.1:' + server.address().port;
    writeDescriptor();
    probeTimer = setInterval(()=>{void probe();},250);
    probeTimer.unref();
    signal.addEventListener('abort',stop,{once:true});
    if (signal.aborted) stop();
    log('已启动本机回环桥；引擎通信使用 Worker MQTT');
    return origin;
  } catch (error) {
    rpc.stop();
    stop();
    throw error;
  }
}
