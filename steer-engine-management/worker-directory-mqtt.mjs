// 远端目录 Worker 主动连接 MQTT。专用主题与每 Worker 的签名密钥分隔权限。
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import mqtt from 'mqtt';
import { workerDirectoryExecutor, workerSeen } from './directory-operations.mjs';

const MAX_BYTES = 16_384;
const WORKER = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,159}$/;

function secret(file) {
  const bytes = readFileSync(file);
  if (bytes.length < 32 || bytes.length > 128) throw new Error('Worker 目录签名文件长度无效');
  return bytes;
}

function signed(message, key, purpose) {
  const data = Buffer.from(JSON.stringify(message)).toString('base64url');
  const signature = createHmac('sha256', key).update(purpose).update('.').update(data).digest('hex');
  return JSON.stringify({data, signature});
}

function verified(bytes, key, purpose) {
  if (!bytes?.length || bytes.length > MAX_BYTES) return;
  try {
    const {data, signature} = JSON.parse(bytes);
    if (typeof data !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) return;
    const expected = createHmac('sha256', key).update(purpose).update('.').update(data).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature,'hex'))) return;
    return JSON.parse(Buffer.from(data,'base64url'));
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
  }
}

function workerTopics(engineId, workerKey) {
  if (!/^[1-9]\d{0,18}$/.test(engineId) || typeof workerKey !== 'string' || !WORKER.test(workerKey)) {
    throw new Error('Worker 目录主题身份不正确');
  }
  const base = 'steer/v1/steer/engines/' + engineId + '/workers/' + workerKey;
  return {command:base + '/down/directory', receipt:base + '/up/directory'};
}

const publishOptions = {qos:1, retain:false, properties:{messageExpiryInterval:120}};

/** reporter 向已登记远端 Worker 转发，验证回执签名后才走已存在的引擎回执主题。 */
export function remoteDirectoryRelay({home, settings, client, send, secretFiles = {}}) {
  const workers = new Map(Object.entries(secretFiles).map(([worker, file]) =>
    [worker, {key:secret(file), ...workerTopics(settings.engineId, worker)}]));
  const receipts = new Map(Array.from(workers, ([worker, entry]) => [entry.receipt, {...entry, worker}]));
  return {
    topics:Array.from(receipts.keys()),
    async command(message) {
      const worker = message.payload?.workerKey;
      const entry = workers.get(worker);
      if (!entry) return false;
      const {operationId,traceId} = message;
      if (workerSeen(home, worker)) {
        await client.publishAsync(entry.command, signed(message, entry.key, 'command'), publishOptions);
      } else {
        await send('WORKER_DIRECTORY_RESULT', operationId, {
          clientId:settings.clientId, workerKey:worker, op:message.payload.op, result:'OFFLINE',
        }, traceId);
      }
      return true;
    },
    async receipt(topic, bytes) {
      const entry = receipts.get(topic);
      if (!entry) return;
      const proof = verified(bytes, entry.key, 'receipt');
      if (!proof || proof.engineId !== settings.engineId || proof.engineEpoch !== settings.engineEpoch ||
          proof.payload?.workerKey !== entry.worker || !/^[1-9]\d{0,18}$/.test(proof.operationId) ||
          !/^[0-9a-f-]{36}$/.test(proof.traceId) || Date.parse(proof.expiresAt) <= Date.now()) return;
      await send('WORKER_DIRECTORY_RESULT', proof.operationId, {
        ...proof.payload, clientId:settings.clientId,
      }, proof.traceId);
    },
  };
}

/** 独立 Worker 运行在接单机的同一账户。只有它自己的 Broker 凭据、主题与密钥。 */
export async function startDirectoryWorker({config, signal, log = () => {}}) {
  const {engineId,engineEpoch,workerKey,clientId,brokerAddress,secretFile,roots} = config;
  const topics = workerTopics(engineId, workerKey);
  if (!engineEpoch || !clientId || !signal) throw new Error('Worker 目录 MQTT 身份缺失');
  const endpoint = new URL(brokerAddress);
  const loopback = endpoint.protocol === 'mqtt:' && ['127.0.0.1','[::1]'].includes(endpoint.hostname);
  if (!loopback && !['mqtts:','wss:'].includes(endpoint.protocol)) throw new Error('Worker Broker 必须使用 TLS');
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      (endpoint.protocol === 'wss:' ? endpoint.pathname !== '/mqtt' : !['','/'].includes(endpoint.pathname))) {
    throw new Error('Worker Broker 地址不正确');
  }
  const key = secret(secretFile);
  const execute = workerDirectoryExecutor({
    home:config.home || resolve(homedir(), '.agent-autoloop'), settings:{engineId,engineEpoch}, worker:workerKey, roots,
  });
  const client = mqtt.connect(endpoint.href, {
    clientId, protocolVersion:5, clean:true, reconnectPeriod:2000, connectTimeout:10000, rejectUnauthorized:true,
    ...(config.caFile ? {ca:readFileSync(config.caFile)} : {}),
    ...(config.certFile ? {cert:readFileSync(config.certFile), key:readFileSync(config.keyFile)} : {}),
    ...(config.usernameFile ? {username:readFileSync(config.usernameFile,'utf8').trim()} : {}),
    ...(config.passwordFile ? {password:readFileSync(config.passwordFile,'utf8').trim()} : {}),
  });
  client.on('error', error => log(error.code || error.name));
  client.on('connect', () => client.subscribeAsync(topics.command,{qos:1}).catch(error => log(error.code || error.name)));
  let pending = false;
  client.on('message', async (topic, bytes, packet) => {
    if (topic !== topics.command || packet.retain || pending) return;
    const message = verified(bytes, key, 'command');
    if (!message || message.payload?.workerKey !== workerKey) return;
    pending = true;
    try {
      const payload = execute(message);
      if (!payload) return;
      const proof = {engineId, engineEpoch, messageId:randomUUID(), operationId:message.operationId,
        traceId:message.traceId, expiresAt:message.expiresAt, payload};
      await client.publishAsync(topics.receipt, signed(proof, key, 'receipt'), publishOptions);
    } catch (error) {
      log(error.code || error.name);
    } finally {
      pending = false;
    }
  });
  if (signal.aborted) await client.endAsync(true);
  else signal.addEventListener('abort', () => client.end(true), {once:true});
  return client;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) throw new Error('用法：node worker-directory-mqtt.mjs <Worker 配置引用>');
  const controller = new AbortController();
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => controller.abort());
  const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  await startDirectoryWorker({config, signal:controller.signal, log:code => console.error('Worker 目录 MQTT', code)});
}
