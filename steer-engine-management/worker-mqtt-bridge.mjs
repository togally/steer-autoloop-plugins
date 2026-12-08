// 本机原生 Autoloop Worker 仍用原生协议。跨机请求只能由本 Worker MQTT 连接发出。
import {createServer} from 'node:http';
import {randomUUID,timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {MAX_PACKET,requestClient,runtimeEnvelope,runtimeQuery,workerTopics} from './worker-mqtt-transport.mjs';

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LOCAL_STATE = 'steer-node/worker-mqtt-loopback.json';
const reply = (res,status,body) => res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'})
  .end(JSON.stringify(body));

export function currentWorkerBridge(home, workerKey) {
  try {
    const {origin,key,pid} = JSON.parse(readFileSync(join(home,LOCAL_STATE),'utf8'));
    const matches = key === workerKey && /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin) &&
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
  const rpc = requestClient(connection,topics,{signal,log:code=>log('Worker MQTT '+code)});
  const descriptor = join(home,LOCAL_STATE);
  const incarnation = randomUUID();
  let updated = 0;
  let origin;
  function writeDescriptor(authenticatedAt) {
    const temp = descriptor + '.' + incarnation;
    writeFileSync(temp,JSON.stringify({origin,key:worker.name,pid:process.pid,authenticatedAt}),{mode:0o600});
    renameSync(temp,descriptor);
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
    if (kind === 'work' && answer.status === 200 && Date.now()-updated > 10000) {
      updated = Date.now();
      try {writeDescriptor(new Date(updated).toISOString());} catch (error) {log('Worker MQTT 状态写入失败 '+error.code);}
    }
    reply(res,answer.status,answer.payload);
  });
  const stop = () => {
    server.close();
    server.closeAllConnections();
    try {rmSync(descriptor,{force:true});} catch {}
  };
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    origin = 'http://127.0.0.1:' + server.address().port;
    writeDescriptor();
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
