// 从原生 Worker HTTP 到引擎 MQTT，Worker 身份只来自 Autoloop 的密钥查找。
import {randomUUID} from 'node:crypto';

export const RUNTIME_PATH = '/v1/steer/worker-runtime';
const REVISION = /^[1-9]\d{0,18}$/;
const TRACE = /^[a-f0-9-]{36}$/;
const REASONS = new Set(['MISSING','DENIED','UNSUPPORTED','INVALID_PATH','ISOLATION_UNAVAILABLE']);
const GLM_STATES = new Set(['READY','INVALID_KEY','CHECK_FAILED']);
const PUBLIC_KEY = /^[A-Za-z0-9+/=]{1,640}$/;
const SEALED_KEY = /^[A-Za-z0-9+/=]{512}$/;
const DIRECTORY_RESULTS = new Set(['MISSING','DENIED','CREATED','AVAILABLE']);
const reply = (body, status=200) => Response.json(body, {status, headers:{'cache-control':'no-store'}});
let relay;

export function bindWorkerRuntime({settings, send, signal}) {
  const pending = new Map();
  const directories = new Map();
  const issued = new Map();
  const identity = workerKey => ({clientId:settings.clientId, workerKey});
  function directoryRequests(workerKey) {
    for (const [id, command] of directories) {
      if (Date.parse(command.expiresAt) <= Date.now()) directories.delete(id);
    }
    return [...directories.values()].filter(command => command.payload.workerKey === workerKey).slice(0,8);
  }
  const connection = {
    snapshot(workerKey, requestSignal, glmRequest) {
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
        pending.set(traceId, {workerKey, finish, glmRequest});
        send('WORKER_RUNTIME_CONFIG_REQUEST',null,{...identity(workerKey),...glmRequest},traceId).catch(abort);
      });
    },
    async confirm(workerKey, result) {
      const {revision, confirmationTraceId, status, reasonCode} = result || {};
      if (typeof revision !== 'string' || !REVISION.test(revision) || !TRACE.test(confirmationTraceId) ||
          (status === 'CONFIRMED' ? reasonCode !== undefined : status !== 'FAILED' || !REASONS.has(reasonCode))) return false;
      const delivered = issued.get(workerKey);
      if (delivered?.revision !== revision || delivered?.confirmationTraceId !== confirmationTraceId) return false;
      await send('WORKER_RUNTIME_CONFIG_RESULT', revision, {...identity(workerKey), revision, status,
        ...(reasonCode && {reasonCode})}, confirmationTraceId);
      return true;
    },
    async glmResult(workerKey, result) {
      const {revision,traceId,status} = result;
      const glm = issued.get(workerKey)?.glm;
      if (!glm || glm.revision !== revision || glm.traceId !== traceId || !GLM_STATES.has(status)) return false;
      await send('WORKER_GLM_RESULT', revision,{...identity(workerKey),revision,status},traceId);
      return true;
    },
    async directoryResult(workerKey, result) {
      const command = directories.get(result.operationId);
      if (!command || command.payload.workerKey !== workerKey || command.traceId !== result.traceId ||
          command.payload.op !== result.op || !DIRECTORY_RESULTS.has(result.result) ||
          Date.parse(command.expiresAt) <= Date.now() || !Number.isFinite(Date.parse(result.checkedAt))) return false;
      const {operationId, traceId, op, checkedAt, canonicalPath} = result;
      if ((result.result === 'DENIED' ? canonicalPath !== undefined : typeof canonicalPath !== 'string') ||
          canonicalPath?.length > 1024) return false;
      await send('WORKER_DIRECTORY_RESULT',operationId,{...identity(workerKey),op,checkedAt,
        result:result.result,...(canonicalPath && {canonicalPath})},traceId);
      directories.delete(operationId);
      return true;
    },
  };
  relay = connection;
  signal.addEventListener('abort', () => {
    if (relay === connection) relay = undefined;
    for (const request of pending.values()) request.finish(null);
  }, {once:true});
  function snapshot(message) {
    const request = pending.get(message.traceId);
    if (!request || message.type !== 'WORKER_RUNTIME_CONFIG_SNAPSHOT' || message.schemaVersion !== 1 ||
        message.tenant !== 'steer' || message.engineId !== settings.engineId ||
        message.engineEpoch !== settings.engineEpoch || !(Date.parse(message.expiresAt) > Date.now())) return;
    const {workerKey, revision, workingRoot, workingRootStatus, confirmationTraceId} = message.payload ?? {};
    if (workerKey !== request.workerKey || typeof revision !== 'string' || !REVISION.test(revision) || revision !== message.operationId ||
        typeof workingRoot !== 'string' || !workingRoot.length || workingRoot.length > 1024 ||
        !['PENDING','CONFIRMED','FAILED'].includes(workingRootStatus) || !TRACE.test(confirmationTraceId)) return;
    const advertised = message.payload.glm;
    const glm = request.glmRequest && typeof advertised?.revision === 'string' &&
      REVISION.test(advertised.revision) &&
      (advertised.sealedKey === undefined || SEALED_KEY.test(advertised.sealedKey))
      ? {revision:advertised.revision,traceId:message.traceId,
        ...(advertised.sealedKey && {sealedKey:advertised.sealedKey})} : undefined;
    issued.set(workerKey,{...issued.get(workerKey),revision,confirmationTraceId,
      ...(glm && {glm:{revision:glm.revision,traceId:glm.traceId}})});
    request.finish({workerKey, revision, workingRoot, workingRootStatus, confirmationTraceId,
      directoryCommands:directoryRequests(workerKey),...(glm && {glm})});
  }
  function directory(message) {
    const {payload,operationId,traceId} = message;
    if (message.type !== 'WORKER_DIRECTORY' || message.schemaVersion !== 1 || message.tenant !== 'steer' ||
        message.engineId !== settings.engineId || message.engineEpoch !== settings.engineEpoch ||
        typeof operationId !== 'string' || !REVISION.test(operationId) || !TRACE.test(traceId) ||
        !['CHECK','CREATE'].includes(payload?.op) || typeof payload.workerKey !== 'string' ||
        typeof payload.workingRoot !== 'string' || typeof payload.workingRootRevision !== 'string' ||
        !REVISION.test(payload.workingRootRevision) || !(Date.parse(message.expiresAt) > Date.now())) return false;
    directoryRequests(payload.workerKey);
    if (directories.size >= 256 || directories.has(operationId)) return true;
    directories.set(operationId,message);
    return true;
  }
  return {snapshot,directory};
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
      if (result?.kind === 'glmFetch') {
        const {publicKey,knownRevision} = result;
        if (typeof publicKey !== 'string' || !PUBLIC_KEY.test(publicKey) ||
            (knownRevision !== undefined && (typeof knownRevision !== 'string' || !REVISION.test(knownRevision)))) {
          return reply({error:'GLM 配置请求无效'},400);
        }
        const snapshot = await relay.snapshot(workerKey,request.signal,{glmPublicKey:publicKey,
          ...(knownRevision && {glmKnownRevision:knownRevision})});
        return snapshot ? reply({glm:snapshot.glm}) : reply({error:'未取得 GLM 配置'},503);
      }
      const reported = result?.kind === 'directory' ? await relay.directoryResult(workerKey,result)
        : result?.kind === 'glmResult' ? await relay.glmResult(workerKey,result) : await relay.confirm(workerKey,result);
      if (!reported) return reply({error:'Worker 回执无效'}, 400);
      return reply({ok:true});
    }
    const snapshot = await relay.snapshot(workerKey, request.signal);
    return snapshot ? reply(snapshot) : reply({error:'未取得 Steer 最新 Worker 配置'}, 503);
  } catch {
    return reply({error:'Steer 配置通道未就绪'}, 503);
  }
}
