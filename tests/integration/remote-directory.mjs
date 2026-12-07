// 两个独立进程通过真实 mTLS MQTT Broker 对指定远端 Worker 的目录进行核对。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { remoteDirectoryRelay } from '../../steer-engine-management/worker-directory-mqtt.mjs';

const require = createRequire(new URL('../../steer-engine-management/package.json', import.meta.url));
const mqtt = require('mqtt');
const fixtures = realpathSync(process.argv[2]);
const brokerAddress = process.argv[3];
const settings = {engineId:'88', engineEpoch:'integration', clientId:'reporter-identity'};
const worker = 'isolated-worker';
const nodeHome = join(fixtures,'node');
const workerHome = join(fixtures,'worker');
const root = join(workerHome,'allowed');
mkdirSync(nodeHome);
mkdirSync(root,{recursive:true});
const db = new DatabaseSync(join(nodeHome,'hub.db'));
db.exec('CREATE TABLE seen (kind TEXT, name TEXT, seen_at TEXT)');
db.prepare('INSERT INTO seen VALUES (?, ?, ?)').run('worker',worker,new Date().toISOString());
db.close();

const secretFile = join(fixtures,'worker-signing.key');
writeFileSync(secretFile,randomBytes(48),{mode:0o600});
const configFile = join(fixtures,'worker.json');
const caFile = join(fixtures,'ca.crt');
writeFileSync(configFile,JSON.stringify({
  engineId:settings.engineId, engineEpoch:settings.engineEpoch, workerKey:worker, clientId:'integration-worker',
  brokerAddress, caFile, certFile:join(fixtures,'worker.crt'), keyFile:join(fixtures,'worker.key'),
  secretFile, roots:[root], home:workerHome,
}));
const child = spawn(process.execPath,[
  new URL('../../steer-engine-management/worker-directory-mqtt.mjs',import.meta.url).pathname, configFile,
],{stdio:['ignore','ignore','inherit']});
const client = await mqtt.connectAsync(brokerAddress,{
  clientId:'integration-reporter', protocolVersion:5, ca:readFileSync(caFile),
  cert:readFileSync(join(fixtures,'reporter.crt')), key:readFileSync(join(fixtures,'reporter.key')),
  reconnectPeriod:0, connectTimeout:4000,
});
const messages = new Map();
const relay = remoteDirectoryRelay({
  home:nodeHome, settings, client, secretFiles:{[worker]:secretFile},
  send:async (type,id,payload,trace) => messages.set(id,{type,payload,trace}),
});
try {
  client.on('message',(topic,bytes) => relay.receipt(topic,bytes));
  await client.subscribeAsync(relay.topics,{qos:1});
  const path = join(root,'new','directory');
  async function operation(id,op,extra = {}) {
    const time = Date.now();
    const message = {schemaVersion:1, tenant:'steer', engineId:settings.engineId, engineEpoch:settings.engineEpoch,
      operationId:id, traceId:randomUUID(), createdAt:new Date(time).toISOString(),
      expiresAt:new Date(time+60000).toISOString(), payload:{workerKey:worker, op, cwd:path, ...extra}};
    for (let attempt=0; attempt<25 && !messages.has(id); attempt++) {
      assert.equal(await relay.command(message),true);
      await delay(200);
    }
    const reply = messages.get(id);
    assert.equal(reply?.type,'WORKER_DIRECTORY_RESULT');
    assert.equal(reply.trace,message.traceId);
    assert.equal(reply.payload.workerKey,worker);
    return reply.payload;
  }
  await client.publishAsync('steer/v1/steer/engines/88/workers/' + worker + '/down/directory',
    JSON.stringify({data:'invalid', signature:'0'.repeat(64)}),{qos:1});
  assert.equal((await operation('81','CREATE')).result,'DENIED');
  assert.equal(existsSync(path),false);
  assert.equal((await operation('82','CHECK')).result,'MISSING');
  assert.equal((await operation('83','CREATE',{checkOperationId:'82'})).result,'CREATED');
  assert.equal(existsSync(path),true);
  assert.equal((await operation('84','CHECK')).canonicalPath,path);
  assert.equal((await operation('85','CHECK',{cwd:nodeHome})).result,'DENIED');
  console.log('mTLS MQTT 远端 Worker 已检查和创建目录，拒绝无缺失证据及超出 Worker 允许根的请求。');
} finally {
  await client.endAsync(true);
  child.kill('SIGTERM');
}
