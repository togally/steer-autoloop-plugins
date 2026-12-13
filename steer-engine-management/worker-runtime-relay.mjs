// 从原生 Worker HTTP 到引擎 MQTT，Worker 身份只来自 Autoloop 的密钥查找。
import {randomUUID} from 'node:crypto';

export const RUNTIME_PATH = '/v1/steer/worker-runtime';
const REVISION = /^[1-9]\d{0,18}$/;
const TRACE = /^[a-f0-9-]{36}$/;
const REASONS = new Set(['MISSING','DENIED','UNSUPPORTED','INVALID_PATH','ISOLATION_UNAVAILABLE']);
const MODEL_STATES = new Set(['READY','INVALID_KEY','CHECK_FAILED']);
const PUBLIC_KEY = /^[A-Za-z0-9+/=]{1,640}$/;
const PROVIDERS = new Set(['glm','minimax']);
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
    snapshot(workerKey, requestSignal, modelRequest) {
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
        pending.set(traceId, {workerKey, finish, modelRequest});
        send('WORKER_RUNTIME_CONFIG_REQUEST',null,{...identity(workerKey),...modelRequest},traceId).catch(abort);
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
    async modelResult(workerKey, result) {
      const {revision,traceId,status} = result;
      const legacy = result.kind === 'glmResult';
      const provider = result.provider;
      if (!legacy && !PROVIDERS.has(provider)) return false;
      const delivered = issued.get(workerKey)?.models?.[legacy ? 'legacyGlm' : provider];
      if (!delivered || delivered.revision !== revision || delivered.traceId !== traceId || !MODEL_STATES.has(status)) return false;
      const type = legacy ? 'WORKER_GLM_RESULT' : 'WORKER_MODEL_PROVIDER_RESULT';
      await send(type, revision,{...identity(workerKey),revision,status,...(!legacy && {provider})},traceId);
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
    const provider = request.modelRequest?.modelProvider;
    const field = provider ? 'modelProvider' : 'glm';
    const advertised = message.payload[field];
    const validEnvelope = advertised?.sealedKey === undefined || (SEALED_KEY.test(advertised.sealedKey) &&
      (!provider || (/^[A-Za-z0-9+/]{16}$/.test(advertised.iv) &&
        typeof advertised.ciphertext === 'string' && /^[A-Za-z0-9+/=]{24,5484}$/.test(advertised.ciphertext))));
    const model = request.modelRequest && typeof advertised?.revision === 'string' &&
      REVISION.test(advertised.revision) && validEnvelope
      ? {revision:advertised.revision,traceId:message.traceId,
        ...(advertised.sealedKey && {sealedKey:advertised.sealedKey}),
        ...(provider && advertised.sealedKey && {iv:advertised.iv,ciphertext:advertised.ciphertext})} : undefined;
    const models = {...issued.get(workerKey)?.models};
    if (model) models[provider || 'legacyGlm'] = {revision:model.revision,traceId:model.traceId};
    issued.set(workerKey,{revision,confirmationTraceId,models});
    request.finish({workerKey, revision, workingRoot, workingRootStatus, confirmationTraceId,
      directoryCommands:directoryRequests(workerKey),
      ...(request.modelRequest?.skillProbe && message.payload.skillScope && {skillScope:message.payload.skillScope}),...(model && {[field]:model})});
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
    while (size <= 192 * 1024) {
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
      if (result?.kind === 'skillProbe') {
        const snapshot = await relay.snapshot(workerKey,request.signal,
          {skillProbe:true, ...(result.inventory && {skillInventory:result.inventory})});
        return snapshot ? reply({revision:snapshot.revision,trace:snapshot.confirmationTraceId,
          scope:snapshot.skillScope}) : reply({error:'未取得 Skill 目录'},503);
      }
      if (['glmFetch','modelProviderFetch'].includes(result?.kind)) {
        const {publicKey,knownRevision,provider} = result;
        const legacy = result.kind === 'glmFetch';
        if ((!legacy && !PROVIDERS.has(provider)) || typeof publicKey !== 'string' || !PUBLIC_KEY.test(publicKey) ||
            (knownRevision !== undefined && (typeof knownRevision !== 'string' || !REVISION.test(knownRevision)))) {
          return reply({error:'模型配置请求无效'},400);
        }
        const fields = legacy ? {glmPublicKey:publicKey, ...(knownRevision && {glmKnownRevision:knownRevision})}
          : {modelProvider:provider,modelPublicKey:publicKey,...(knownRevision && {modelKnownRevision:knownRevision})};
        const snapshot = await relay.snapshot(workerKey,request.signal,fields);
        const field = legacy ? 'glm' : 'modelProvider';
        return snapshot ? reply({[field]:snapshot[field]}) : reply({error:'未取得模型配置'},503);
      }
      const reported = result?.kind === 'directory' ? await relay.directoryResult(workerKey,result)
        : ['glmResult','modelProviderResult'].includes(result?.kind) ? await relay.modelResult(workerKey,result) : await relay.confirm(workerKey,result);
      if (!reported) return reply({error:'Worker 回执无效'}, 400);
      return reply({ok:true});
    }
    const snapshot = await relay.snapshot(workerKey, request.signal);
    return snapshot ? reply(snapshot) : reply({error:'未取得 Steer 最新 Worker 配置'}, 503);
  } catch {
    return reply({error:'Steer 配置通道未就绪'}, 503);
  }
}
