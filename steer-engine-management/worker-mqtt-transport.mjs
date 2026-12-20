import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {getCACertificates} from 'node:tls';
import mqtt from 'mqtt';

export const WORKER_KEY = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,159}$/;
export const ENGINE_ID = /^[1-9][0-9]{0,18}$/;
export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const MAX_PACKET = 1024 * 1024 + 8192;
const BASE = 'steer/v1/steer';

export function workerTopics(engineId, workerKey) {
  if (typeof engineId !== 'string' || !ENGINE_ID.test(engineId) || BigInt(engineId) > 9223372036854775807n ||
      typeof workerKey !== 'string' || !WORKER_KEY.test(workerKey)) throw new Error('Worker MQTT 身份无效');
  const base = BASE + '/engines/' + engineId + '/workers/' + workerKey;
  return {up:base+'/up/runtime', down:base+'/down/runtime'};
}

export function brokerEndpoint(value) {
  const url = new URL(value);
  const tls = ['mqtts:','wss:'].includes(url.protocol);
  const loopback = url.protocol === 'mqtt:' && ['127.0.0.1','[::1]'].includes(url.hostname);
  if ((!tls && !loopback) || url.username || url.password || url.search || url.hash ||
      (url.protocol === 'wss:' ? url.pathname !== '/mqtt' : !['','/'].includes(url.pathname))) {
    throw new Error('Worker Broker 地址无效');
  }
  return url.href;
}

export function mqttClient(connection) {
  return mqtt.connect(brokerEndpoint(connection.brokerUri), {
    clientId:connection.clientId, username:connection.username, password:connection.password,
    // 每次连接由下方 connect 回调主动订阅并核对授权，避免重复订阅返回空列表。
    resubscribe:false,
    protocolVersion:5, clean:true, reconnectPeriod:2000, connectTimeout:8000,
    reconnectOnConnackError:true, rejectUnauthorized:true,
    ...(connection.caFile && {ca:[...getCACertificates('default'),readFileSync(connection.caFile)]}),
  });
}

export function decoded(packet, bytes) {
  if (packet.retain || !bytes.length || bytes.length > MAX_PACKET) return null;
  try {
    const message = JSON.parse(bytes);
    return message?.schemaVersion === 1 && typeof message.requestId === 'string' &&
      UUID.test(message.requestId) ? message : null;
  } catch {
    return null;
  }
}

export async function publishPacket(client, topic, message, expiry) {
  if (!client.connected) throw new Error('Worker MQTT 通道未连接');
  const json = JSON.stringify(message);
  if (Buffer.byteLength(json) > MAX_PACKET) throw new Error('Worker MQTT 报文过大');
  await client.publishAsync(topic,json,{qos:1,retain:false,properties:{messageExpiryInterval:expiry}});
}

// 仅记录实际完成 MQTT 发送的提审结果。日志不包含仓库、分支、人员、正文或认证资料。
export async function sendBranchReceipt(client,topic,result,log){
  if(!result)return;
  await publishPacket(client,topic,result,60);
  if(!['PROPOSE','INSPECT'].includes(result.op)||!ENGINE_ID.test(result.event)||
      !Array.isArray(result.results)||result.results.length>32)return;
  const states=result.results.map(row=>['OPEN','DRAFT','MERGED','UNCHANGED','MOVED','ERROR','MISSING',
    'CLOSED','CONFLICT','NO_DEVELOP'].includes(row?.state)?row.state:'UNKNOWN');
  log('研发提审回执已发送 event='+result.event+' '+states.join(','));
}

export function requestClient(connection, topics, {signal,cleanup,discussion,log = () => {}} = {}) {
  const client = mqttClient(connection);
  let ready = false;
  const pending = new Map();
  client.on('error', error=>log(error.code || error.name));
  client.on('connect', async()=>{
    try {
      const grants = await client.subscribeAsync(topics.down,{qos:1});
      ready = grants.some(grant=>grant.topic === topics.down && grant.qos <= 1);
    } catch (error) {log(error.code || error.name);}
  });
  const disconnected = () => {
    ready = false;
    for (const item of pending.values()) item.finish(null);
  };
  // 独立订阅失败时仍保留原派单通道。旧的 Broker 规则更新后可在原连接补订。
  let retry;
  const subscribeChat = async()=>{
    clearTimeout(retry);
    if (!client.connected || !discussion || signal?.aborted) return;
    try {
      const grants=await client.subscribeAsync(discussion.down,{qos:1,rap:true,rh:2});
      if (grants.some(item=>item.topic===discussion.down && item.qos===1)) return;
    } catch { /* 配置尚未同步 */ }
    if (client.connected && !signal?.aborted) retry=setTimeout(subscribeChat,30000).unref();
  };
  if (discussion) client.on('connect',subscribeChat);
  client.on('close',()=>{clearTimeout(retry);disconnected();});
  client.on('message',(topic,bytes,packet)=>{
    if (discussion && topic===discussion.down && packet.qos===1) {
      const chat=decoded(packet,bytes);
      if (chat) discussion.handle(chat,frame=>publishPacket(client,discussion.up,frame,10))
        .catch(()=>log('实时对话回执未送达'));
      return;
    }
    if (topic !== topics.down) return;
    const message = decoded(packet,bytes);
    if(message?.type==='BRANCH_CLEANUP' && cleanup){
      cleanup(message).then(result=>sendBranchReceipt(client,topics.up,result,log))
        .catch(()=>log('分支操作回执未送达'));
      return;
    }
    if (message) pending.get(message.requestId)?.finish(message);
  });
  const stop = () => {disconnected(); client.end(true);};
  if (signal?.aborted) stop();
  else signal?.addEventListener('abort',stop,{once:true});
  return {
    ready:()=>ready,
    stop,
    request(message, {timeout=8000,signal:requestSignal}={}) {
      if (!ready || signal?.aborted || requestSignal?.aborted ||
          pending.has(message.requestId) || pending.size >= 64) return Promise.resolve(null);
      return new Promise(resolve=>{
        const finish = value => {
          clearTimeout(timer);
          pending.delete(message.requestId);
          requestSignal?.removeEventListener('abort', abort);
          resolve(value);
        };
        const abort = () => finish(null);
        const timer = setTimeout(abort,timeout);
        pending.set(message.requestId,{finish});
        requestSignal?.addEventListener('abort',abort,{once:true});
        publishPacket(client,topics.up,{schemaVersion:1,...message}, Math.ceil(timeout/1000)).catch(abort);
      });
    },
  };
}

export function runtimeQuery(method, path) {
  if (method === 'GET' && /^\/v1\/work\?(?:[^\x00-\x20#]{1,8192})$/.test(path)) return 'work';
  if (method === 'POST' && /^\/v1\/runs\/[1-9][0-9]{0,15}\/(started|result|bundle)$/.test(path)) return 'run';
  if ((method === 'GET' || method === 'POST') && path === '/v1/steer/worker-runtime') return 'directory';
  return null;
}

export function runtimeEnvelope(method, path, {token, payload} = {}) {
  const timeout = runtimeQuery(method,path) === 'work' ? 65000 : 15000;
  return {
    packet:{requestId:randomUUID(),type:'WORKER_RPC',method,path,expiresAt:new Date(Date.now()+timeout).toISOString(),
      ...(token && {token}), ...(payload !== undefined && {payload})},
    timeout,
  };
}
