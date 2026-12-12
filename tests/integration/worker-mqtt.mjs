// 真实 Autoloop 和 MQTT 5 Broker，平台领证与配置应答为夹具。Broker 账户由测试环境预配置。
import assert from 'node:assert/strict';
import {createHash,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {execFile,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {cpSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {enrollWorker} from '../../steer-engine-management/worker-enroll.mjs';
import {workerMqttHub} from '../../steer-engine-management/worker-mqtt-hub.mjs';
import {startWorkerMqttBridge} from '../../steer-engine-management/worker-mqtt-bridge.mjs';
import {bindWorkerRuntime} from '../../steer-engine-management/worker-runtime-relay.mjs';
import {requestClient,runtimeEnvelope,workerTopics} from '../../steer-engine-management/worker-mqtt-transport.mjs';

const mqtt = createRequire(new URL('../../steer-engine-management/package.json',import.meta.url))('mqtt');
const [source,broker] = process.argv.slice(2);
if (!source || !broker) throw new Error('请传入 Autoloop 源码目录和隔离 MQTT 5 Broker 地址');
const temp = mkdtempSync(join(tmpdir(),'steer-mqtt-worker-'));
const app = join(temp,'app');
const home = join(temp,'hub');
const workerHome = join(temp,'worker');
const workerB = 'worker-b';
const freshHostname = 'MacBook-Pro-2.local';
const freshWorker = 'macbook-pro-2-local';
const keyA = randomBytes(32).toString('base64url'), keyB = randomBytes(32).toString('base64url');
const hash = value=>createHash('sha256').update(value).digest('hex');
const seed = 'bootstrap-fixture-secret-123456789';
const formal = 'worker-a-client';
const formalPassword = createHmac('sha256',seed).update('steer-worker-session/v1/'+formal).digest('base64url');
const settings = {engineId:'991',engineEpoch:'fixture-epoch',clientId:'fixture-engine'};
const bootstrap = 'steer/v1/steer/workers/bootstrap/session-test';
const stop = new AbortController();
const failures = [];
const clients = [];
let native,server,bridgeStop;

async function connect(username,password) {
  const client = await mqtt.connectAsync(broker,{clientId:username,username,password,protocolVersion:5,
    connectTimeout:3000,reconnectPeriod:0});
  client.on('error',()=>{});
  clients.push(client);
  return client;
}

try {
  cpSync(resolve(source),app,{recursive:true,filter:path=>!['/.git','/node_modules'].some(part=>path.endsWith(part))});
  mkdirSync(home);
  mkdirSync(workerHome);
  mkdirSync(join(workerHome,'steer-node'));
  process.env.AGENT_AUTOLOOP_HOME = home;
  process.env.AGENT_AUTOLOOP_RULES = join(home,'rules.json');
  writeFileSync(join(home,'config.json'),JSON.stringify({url:'http://127.0.0.1',hub:{listen:'127.0.0.1:29999'}}));
  writeFileSync(join(workerHome,'config.json'),JSON.stringify({url:'https://legacy.invalid',worker:{name:'worker-a',key:keyA}}));
  writeFileSync(process.env.AGENT_AUTOLOOP_RULES,JSON.stringify({
    agents:{agent:{name:'测试',worker:'worker-a',use:'command',command:['fixture']}},
    sources:{fixture:{name:'测试'}},channels:{},
    rules:[{name:'worker-mqtt-qa',to:'agent',cwd:home,when:{source:'fixture',types:['fixture.test']},prompt:'测试'}],
  }));
  const installer = new URL('../../steer-engine-management/install-worker-runtime.mjs',import.meta.url);
  const env = {...process.env,STEER_AUTOLOOP_APP_HOME:app};
  for (let count=0;count<2;count++) execFileSync(process.execPath,[installer.pathname],{env,stdio:'ignore'});
  const load = file=>import(pathToFileURL(join(app,file)).href);
  native = await load('host/runtime.ts');
  native.keepKeyHash('worker','worker-a',hash(keyA));
  server = (await load('host/http.ts')).serve(0,'127.0.0.1');
  await once(server,'listening');
  const nativeHandle = globalThis[Symbol.for('steer.autoloop.mqtt-worker')].handle;
  const engineMqtt = await connect('integration-hub','hub-fixture');
  const platform = await connect('integration-platform','platform-fixture');
  let boundRuntime;
  const publications = [];
  const send = async (type,operationId,payload,traceId)=>{
    publications.push({type,operationId,payload,traceId});
    if (type === 'WORKER_RUNTIME_CONFIG_REQUEST') {
      boundRuntime.snapshot({schemaVersion:1,tenant:'steer',...settings,type:'WORKER_RUNTIME_CONFIG_SNAPSHOT',
        operationId:'9',traceId,expiresAt:new Date(Date.now()+10000).toISOString(),
        payload:{workerKey:payload.workerKey,revision:'9',workingRoot:'~/steer-work',
          workingRootStatus:'CONFIRMED',confirmationTraceId:randomUUID()}});
    }
  };
  boundRuntime = bindWorkerRuntime({settings,send,signal:stop.signal});
  const hub = workerMqttHub({home,native,handle:nativeHandle,settings,client:engineMqtt,send,signal:stop.signal,
    log:error=>failures.push(error)});
  await engineMqtt.subscribeAsync(hub.subscription,{qos:1});
  engineMqtt.on('message',(topic,body,packet)=>hub.message(topic,body,packet));
  const register = (workerKey,credentialSha256)=>hub.register({schemaVersion:1,tenant:'steer',...settings,
    type:'WORKER_CREDENTIAL_REGISTER',operationId:'81',traceId:randomUUID(),createdAt:new Date().toISOString(),
    expiresAt:new Date(Date.now()+30000).toISOString(),payload:{workerKey,credentialSha256}});
  await register('worker-a',hash(keyB));
  assert.equal(publications.at(-1).payload.reasonCode,'WORKER_KEY_CONFLICT');
  assert.equal(native.whose('worker',keyA),'worker-a');
  await register(workerB,hash(keyB));
  assert.equal(publications.at(-1).payload.status,'REGISTERED');
  await platform.subscribeAsync(bootstrap+'/up',{qos:1});
  let discovered = 0, enrolled = 0;
  let expectedWorker = 'worker-a';
  let registeredHash;
  platform.on('message',async(topic,bytes)=>{
    if (topic !== bootstrap+'/up') return;
    try {
      const {type,requestId,engineId,workerKey,credentialSha256} = JSON.parse(bytes);
      const base = {schemaVersion:1,requestId};
      const reply = type === 'DISCOVER' ? {type:'DISCOVERY',status:'READY',engines:[{engineId:settings.engineId,name:'隔离引擎'}]}
        : {type:'ENROLLMENT',status:'COMPLETED',connection:{clientId:formal,username:'steer-managed-'+formal,engineId:settings.engineId,workerKey:expectedWorker}};
      if (type === 'DISCOVER') discovered++;
      if (type === 'ENROLL') {
        enrolled++;
        assert.equal(engineId,settings.engineId);
        assert.equal(workerKey,expectedWorker);
        if (workerKey === 'worker-a') assert.equal(credentialSha256,hash(keyA));
        else registeredHash = credentialSha256;
        assert.equal(bytes.includes(keyA),false);
        await register(workerKey,credentialSha256);
        assert.equal(publications.at(-1).payload.status,'REGISTERED');
      }
      await platform.publishAsync(bootstrap+'/down',JSON.stringify({...base,...reply}),{qos:1});
    } catch (error) {failures.push(error.message);}
  });
  const code = 'steer-worker-v1.'+Buffer.from(JSON.stringify({brokerUri:broker,sessionId:'session-test',
    clientId:'bootstrap-test',password:seed,expiresAt:new Date(Date.now()+60000).toISOString()})).toString('base64url');
  const result = await enrollWorker({home:workerHome,code,engine:settings.engineId});
  assert.deepEqual(result,{workerKey:'worker-a',engineId:settings.engineId,resumed:false});
  const config = JSON.parse(readFileSync(join(workerHome,'config.json')));
  assert.equal(config.url,'http://127.0.0.1');
  assert.equal(config.worker.key,keyA);
  assert.equal(config.steerMqtt.password,formalPassword);
  assert.equal((await enrollWorker({home:workerHome,code,engine:settings.engineId})).resumed,true);
  assert.equal(discovered,1);
  assert.equal(enrolled,1);
  const enrollEntry = new URL('../../steer-engine-management/worker-enroll.mjs',import.meta.url).pathname;
  const pty = new URL('./worker-enroll-pty.py',import.meta.url).pathname;
  for (const mode of ['terminal','pipe']) {
    const cliHome = join(temp,'worker-'+mode);
    mkdirSync(cliHome);
    writeFileSync(join(cliHome,'config.json'),JSON.stringify({worker:{name:'worker-a',key:keyA}}));
    await promisify(execFile)('python3',[pty,process.execPath,enrollEntry,mode],{
      timeout:18000,env:{...process.env,AGENT_AUTOLOOP_HOME:cliHome,STEER_FIXTURE_CODE:code},
    });
    assert.equal(JSON.parse(readFileSync(join(cliHome,'config.json'))).steerMqtt.engineId,settings.engineId);
  }
  assert.equal(discovered,3);
  assert.equal(enrolled,3);
  expectedWorker = freshWorker;
  const freshHome = join(temp,'worker-fresh');
  const setHostname = 'import os from "node:os"; import {syncBuiltinESMExports} from "node:module";' +
    `os.hostname = () => ${JSON.stringify(freshHostname)}; syncBuiltinESMExports();`;
  await promisify(execFile)('python3',[pty,process.execPath,enrollEntry,'terminal'],{
    timeout:18000,env:{...process.env,AGENT_AUTOLOOP_HOME:freshHome,STEER_FIXTURE_CODE:code,
      NODE_OPTIONS:'--import=data:text/javascript,'+encodeURIComponent(setHostname)},
  });
  const freshConfig = JSON.parse(readFileSync(join(freshHome,'config.json')));
  assert.equal(freshConfig.worker.name,freshWorker);
  assert.equal(freshConfig.steerMqtt.workerKey,freshWorker);
  assert.equal(registeredHash,hash(freshConfig.worker.key));
  assert.equal(native.whose('worker',freshConfig.worker.key),freshWorker);
  assert.equal(discovered,4);
  assert.equal(enrolled,4);
  let origin;
  const workPath = '/v1/work?claim=worker-a-stable-claim&capacity=1&wait=0';
  const request = async (path,{method='GET',token=keyA,payload,status=200}={})=>{
    const response = await fetch(origin+path,{method,headers:{authorization:'Bearer '+token},
      ...(payload && {body:JSON.stringify(payload)})});
    const body = await response.json();
    assert.equal(response.status,status,JSON.stringify(body));
    return body;
  };
  async function restartWorker() {
    bridgeStop?.abort();
    bridgeStop = new AbortController();
    origin = await startWorkerMqttBridge({home:workerHome,config,signal:bridgeStop.signal,log:()=>{}});
    // 空闲时只等安装脚本的状态命令，不发起任何会领取任务的本机请求。
    const {stdout} = await promisify(execFile)(process.execPath,[enrollEntry,'--wait','8'],{
      timeout:12000,env:{...process.env,AGENT_AUTOLOOP_HOME:workerHome},
    });
    assert.deepEqual(JSON.parse(stdout),{workerKey:'worker-a',engineId:settings.engineId,transport:'mqtt',authenticated:true});
  }
  await restartWorker();
  const codexFixture = join(workerHome,'codex-fixture');
  writeFileSync(codexFixture,`#!/bin/sh
case " $* " in
  *" -m gpt-5.6-luna "*)
    printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"STEER_MODEL_OK"}}' '{"type":"turn.completed"}'
    ;;
  *)
    printf '%s\n' '{"type":"error","message":"model_not_found"}'
    exit 1
    ;;
esac
`,{mode:0o700});
  writeFileSync(join(workerHome,'steer-node/worker-runtime.json'),JSON.stringify({
    appHome:app,codex:codexFixture,codexHome:workerHome,
  }));
  assert.equal(await hub.checkCodex('worker-a',{model:'gpt-5.6-luna',effort:'medium'}),'OK');
  assert.equal(await hub.checkCodex('worker-a',{model:'gpt-6.1-terra',effort:'medium'}),'CODEX_MODEL_UNAVAILABLE');
  assert.equal(await hub.checkCodex('unknown-worker',{model:'gpt-5.6-luna'}),'CODEX_CHECK_UNAVAILABLE');
  const descriptor = join(workerHome,'steer-node','worker-mqtt-loopback.json');
  const current = JSON.parse(readFileSync(descriptor,'utf8'));
  writeFileSync(descriptor,JSON.stringify({...current,engineId:'992'}));
  const wrongEngine = await promisify(execFile)(process.execPath,[enrollEntry,'--status'],{
    env:{...process.env,AGENT_AUTOLOOP_HOME:workerHome},
  });
  assert.equal(JSON.parse(wrongEngine.stdout).authenticated,false);
  writeFileSync(descriptor,JSON.stringify(current));
  const shadow = await fetch('http://127.0.0.1:'+server.address().port+workPath,
    {headers:{'x-steer-worker':'worker-a'}});
  assert.equal(shadow.status,401);
  assert.equal((await request('/v1/steer/worker-runtime')).revision,'9');
  await request('/v1/state',{status:404});
  native.execute('ingest',['fixture',{id:'mqtt-job',type:'fixture.test',subject:'fixture-application',summary:'测试'}]);
  const same = await request(workPath);
  await restartWorker();
  const retransmitted = await request(workPath);
  const {run,token} = retransmitted.job;
  assert.deepEqual({...retransmitted.job,token:null},{...same.job,token:null});
  assert.equal(native.db.prepare('SELECT count(*) AS n FROM runs').get().n,1);

  const bConnection = {brokerUri:broker,clientId:'steer-managed-worker-b',username:'steer-managed-worker-b',password:'worker-b-fixture'};
  const b = requestClient(bConnection,workerTopics(settings.engineId,workerB),{signal:stop.signal});
  for (let i=0; i<40 && !b.ready(); i++) await delay(100);
  assert.equal(b.ready(),true);
  const done = {outcome:'done',summary:'MQTT 完成'};
  const path = '/v1/runs/'+run+'/result';
  const otherWorker = runtimeEnvelope('POST',path,{token,payload:done});
  assert.equal((await b.request(otherWorker.packet)).status,401);
  const wrongTopic = await mqtt.connectAsync(broker,{...bConnection,clientId:'worker-cross-topic',
    protocolVersion:5,reconnectPeriod:0});
  clients.push(wrongTopic);
  wrongTopic.on('error',()=>{});
  await assert.rejects(wrongTopic.publishAsync(workerTopics(settings.engineId,'worker-a').up,
    JSON.stringify({schemaVersion:1,...otherWorker.packet}),{qos:1}));
  const guessed = runtimeEnvelope('POST','/v1/runs/'+(run+1)+'/result',{token:keyB,payload:done});
  assert.equal((await b.request(guessed.packet)).status,401);
  await request('/v1/runs/'+run+'/started',{method:'POST',token,payload:{}});
  const completed = await request(path,{method:'POST',token,payload:done});
  await restartWorker();
  assert.deepEqual(await request(path,{method:'POST',token,payload:done}),{...completed,duplicate:true});
  assert.equal(native.db.prepare('SELECT state FROM runs WHERE id=?').get(run).state,'done');
  assert.deepEqual(failures,[]);
  console.log('通过：新 Worker 用规范化主机名登记；MQTT 接入保留现有原生密钥；重复领证、接单、结果幂等；跨 Worker 和猜测运行号被拒；实时目录经专属主题到达。');
} finally {
  bridgeStop?.abort();
  stop.abort();
  for (const client of clients) await client.endAsync(true);
  if (server) {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  if (native?.db.isOpen) native.db.close();
  rmSync(temp,{recursive:true,force:true});
}
