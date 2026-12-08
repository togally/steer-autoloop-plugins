// 从原生 Worker HTTP 到引擎 MQTT，Worker 身份只来自 Autoloop 的密钥查找。
import {randomUUID} from 'node:crypto';

export const RUNTIME_PATH = '/v1/steer/worker-runtime';
const REVISION = /^[1-9]\d{0,18}$/;
const TRACE = /^[a-f0-9-]{36}$/;
const REASONS = new Set(['MISSING','DENIED','UNSUPPORTED','INVALID_PATH','ISOLATION_UNAVAILABLE']);
const reply = (body, status=200) => Response.json(body, {status, headers:{'cache-control':'no-store'}});
let relay;

export function bindWorkerRuntime({settings, send, signal}) {
  const pending = new Map();
  const identity = workerKey => ({clientId:settings.clientId, workerKey});
  const connection = {
    snapshot(workerKey, requestSignal) {
      if (signal.aborted || requestSignal.aborted || pending.size >= 256) return Promise.resolve(null);
      const traceId = randomUUID();
      return new Promise(resolve => {
        const finish = value => {
          clearTimeout(timer);
          requestSignal.removeEventListener('abort', abort);
          pending.delete(traceId);
          resolve(value);
        };
        const abort = () => finish(null);
        const timer = setTimeout(abort, 8000);
        requestSignal.addEventListener('abort', abort, {once:true});
        pending.set(traceId, {workerKey, finish});
        send('WORKER_RUNTIME_CONFIG_REQUEST', null, identity(workerKey), traceId).catch(abort);
      });
    },
    async confirm(workerKey, result) {
      const {revision, confirmationTraceId, status, reasonCode} = result || {};
      if (!REVISION.test(revision) || !TRACE.test(confirmationTraceId) ||
          (status === 'CONFIRMED' ? reasonCode !== undefined : status !== 'FAILED' || !REASONS.has(reasonCode))) return false;
      await send('WORKER_RUNTIME_CONFIG_RESULT', revision, {...identity(workerKey), revision, status,
        ...(reasonCode && {reasonCode})}, confirmationTraceId);
      return true;
    },
  };
  relay = connection;
  signal.addEventListener('abort', () => {
    if (relay === connection) relay = undefined;
    for (const request of pending.values()) request.finish(null);
  }, {once:true});
  return message => {
    const request = pending.get(message.traceId);
    if (!request || message.type !== 'WORKER_RUNTIME_CONFIG_SNAPSHOT' || message.schemaVersion !== 1 ||
        message.tenant !== 'steer' || message.engineId !== settings.engineId ||
        message.engineEpoch !== settings.engineEpoch || !(Date.parse(message.expiresAt) > Date.now())) return;
    const {workerKey, revision, workingRoot, workingRootStatus, confirmationTraceId} = message.payload ?? {};
    if (workerKey !== request.workerKey || !REVISION.test(revision) || revision !== message.operationId ||
        typeof workingRoot !== 'string' || !workingRoot.length || workingRoot.length > 1024 ||
        !['PENDING','CONFIRMED','FAILED'].includes(workingRootStatus) || !TRACE.test(confirmationTraceId)) return;
    request.finish({workerKey, revision, workingRoot, workingRootStatus, confirmationTraceId});
  };
}

async function smallJson(request) {
  if (!request.body) return null;
  const stream = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size <= 4096) {
      const {done,value} = await stream.read();
      if (done) return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      size += value.byteLength;
      chunks.push(value);
    }
    // 主服务会关闭还有请求数据的连接。
    return null;
  } catch {
    return null;
  } finally {
    stream.releaseLock();
  }
}

export async function serveWorkerRuntime(request, whose) {
  if (!['GET','POST'].includes(request.method)) return reply({error:'方法不支持'}, 405);
  const token = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
  const workerKey = token && whose('worker', token);
  if (!workerKey) return reply({error:'需要本机 Worker 密钥'}, 401);
  if (!relay) return reply({error:'Steer 配置通道未就绪'}, 503);
  try {
    if (request.method === 'POST') {
      const result = await smallJson(request);
      if (!await relay.confirm(workerKey, result)) return reply({error:'配置回执无效'}, 400);
      return reply({ok:true});
    }
    const snapshot = await relay.snapshot(workerKey, request.signal);
    return snapshot ? reply(snapshot) : reply({error:'未取得 Steer 最新 Worker 配置'}, 503);
  } catch {
    return reply({error:'Steer 配置通道未就绪'}, 503);
  }
}
