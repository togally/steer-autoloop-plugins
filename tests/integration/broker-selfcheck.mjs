// 真实 TLS Broker、两个节点身份和独立本机引擎，验证定向自检及重启后的配置发布。
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import http from 'node:http';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const [appArgument, certificateDirectory, broker, container] = process.argv.slice(2);
const app = resolve(appArgument);
const home = join(certificateDirectory,'isolated-node');
const nodeA = '101', nodeB = '202', epoch = 'fixture-b';
const worker = 'scoped-local-worker';
const mqtt = createRequire(new URL('../../steer-engine-management/package.json',import.meta.url))('mqtt');
const prefix = id => 'steer/v1/steer/engines/' + id;
const up = id => prefix(id) + '/up/receipt';
const down = id => prefix(id) + '/down/command';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

mkdirSync(home);
process.env.AGENT_AUTOLOOP_HOME = home;
process.env.AGENT_AUTOLOOP_RULES = join(home,'rules.json');
const source = 'fixture-source';
const initial = JSON.stringify({agents:{fixture:{name:'隔离 Agent',use:'command',command:['fixture'],worker}},
  sources:{[source]:{name:'独立来源'}},channels:{},rules:[]});
writeFileSync(process.env.AGENT_AUTOLOOP_RULES,initial);
const load = file => import(pathToFileURL(join(app,file)).href);
const runtime = await load('host/runtime.ts');
const native = (await load('host/http.ts')).serve(0,'127.0.0.1',{commit:'fixture'});
await once(native,'listening');
const nativeOrigin = 'http://127.0.0.1:' + native.address().port;
const sourceKey=runtime.addKey('source',source);
const workerKey=runtime.addKey('worker',worker);

let health='HEALTHY';
const healthEndpoint=http.createServer(async (request,response)=>{
  if (health === 'TIMEOUT') return;
  if (health === 'FAILED') {response.writeHead(503).end(); return;}
  const observed = await fetch(nativeOrigin + '/healthz');
  response.writeHead(observed.status,{'Content-Type':'application/json'}).end(await observed.text());
});
healthEndpoint.listen(0,'127.0.0.1');
await once(healthEndpoint,'listening');
writeFileSync(join(home,'config.json'),JSON.stringify({url:'http://127.0.0.1:'+healthEndpoint.address().port}));

const tls = name => ({
  ca:readFileSync(join(certificateDirectory,'ca.crt')),
  cert:readFileSync(join(certificateDirectory,name+'.crt')), key:readFileSync(join(certificateDirectory,name+'.key')),
  protocolVersion:5, clean:false, reconnectPeriod:250, connectTimeout:4000,
  properties:{sessionExpiryInterval:180},
});
const a=await mqtt.connectAsync(broker,{...tls('node-a'),clientId:'fixture-node-a'});
const platform=await mqtt.connectAsync(broker,{...tls('platform'),clientId:'fixture-platform'});
const messages=[], wrongTopic = [];
for(const client of [a,platform]) client.on('error',()=>{});
platform.on('message',(topic,body)=>messages.push({topic,body:JSON.parse(body)}));
a.on('message',(topic,body)=>wrongTopic.push({topic,body:body.toString()}));
await a.subscribeAsync([down(nodeA),down(nodeB)],{qos:1});
await platform.subscribeAsync([up(nodeA),up(nodeB),prefix(nodeB)+'/up/status'],{qos:1});
const launch = `
import {runReporter} from ${JSON.stringify(new URL('../../steer-engine-management/reporter.mjs',import.meta.url).href)};
const [appHome,brokerAddress,engineId,engineEpoch]=process.argv.slice(1);
const signal=new AbortController();
process.on('SIGTERM',()=>signal.abort());
await runReporter({options:{appHome,brokerAddress,engineId,engineEpoch,clientId:'fixture-node-b',releaseEnabled:true},
  signal:signal.signal,log:()=>{}});
`;
const node = spawn(process.execPath,['--experimental-strip-types','--input-type=module','-e',launch,app,broker,nodeB,epoch],{
  env:{...process.env,STEER_NODE_CA_FILE:join(certificateDirectory,'ca.crt'),
    STEER_NODE_CERT_FILE:join(certificateDirectory,'node-b.crt'),
    STEER_NODE_KEY_FILE:join(certificateDirectory,'node-b.key')},
  stdio:['ignore','ignore','inherit'],
});
function command(id,type,payload,life=60000) {
  const now=Date.now()+Math.min(life,0)-1;
  return {schemaVersion:1, type, tenant:'steer', engineId:nodeB, engineEpoch:epoch, operationId:id,
    traceId:randomUUID(), messageId:randomUUID(), createdAt:new Date(now).toISOString(),
    expiresAt:new Date(Date.now()+life).toISOString(),payload};
}
async function publish(msg) {
  await platform.publishAsync(down(nodeB),JSON.stringify(msg),{qos:1,retain:false});
}
async function until(read,message) {
  for(let attempt=0;attempt<120;attempt++) {
    const found=read(); if(found) return found;
    await delay(100);
  }
  throw new Error(message);
}
const returned = (id,kind) => messages.find(row=>row.body.operationId===id && row.body.type===kind)?.body;
function check(id) {return until(()=>returned(id,'SELF_CHECK_RESULT'),'目标节点未返回 '+id);}
async function call(url,key,payload) {
  const res=await fetch(nativeOrigin+url,{method:payload?'POST':'GET',
    headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
    body:payload ? JSON.stringify(payload) : undefined});
  assert.equal(res.status,200,await res.clone().text()); return res.json();
}

try {
  await until(()=>messages.find(row=>row.body.type==='CONFIG_BASELINE'),'节点未接入');
  await call('/v1/work?claim=initial&capacity=1&wait=0',workerKey);
  const wrong=command('800','SELF_CHECK',{});
  await a.publishAsync(up(nodeB),JSON.stringify({...wrong,type:'SELF_CHECK_RESULT'}),{qos:1}).catch(()=>{});
  await publish(command('801','SELF_CHECK',{}));
  assert.equal((await check('801')).payload.engineHealth,'HEALTHY');
  health='FAILED';
  await publish(command('802','SELF_CHECK',{}));
  assert.equal((await check('802')).payload.engineHealth,'FAILED');
  health='TIMEOUT';
  await publish(command('803','SELF_CHECK',{}));
  assert.equal((await check('803')).payload.engineHealth,'TIMEOUT');
  health='HEALTHY';
  await publish(command('804','SELF_CHECK',{}));
  assert.equal((await check('804')).payload.engineHealth,'HEALTHY');
  assert.equal(wrongTopic.filter(result=>result.topic===down(nodeB)).length,0);
  assert.ok(!returned('800','SELF_CHECK_RESULT'));

  // 只暂停隔离 Reporter 进程。暂停时发送的过期命令不应在恢复后执行。
  node.kill('SIGSTOP');
  await publish(command('809','SELF_CHECK',{},500));
  await delay(800);
  node.kill('SIGCONT');
  await publish({...command('810','SELF_CHECK',{}),engineEpoch:'unregistered-epoch'});
  await publish(command('811','SELF_CHECK',{}));
  assert.equal((await check('811')).payload.engineHealth,'HEALTHY');
  assert.ok(!returned('809','SELF_CHECK_RESULT'));
  assert.ok(!returned('810','SELF_CHECK_RESULT'));

  // 保留 Broker 磁盘会话和操作标识，真实容器停止再启动。
  const disconnected=once(platform,'close');
  execFileSync('docker',['stop','-t','3',container],{stdio:'ignore'});
  await disconnected;
  execFileSync('docker',['start',container],{stdio:'ignore'});
  await until(()=>platform.connected,'平台未在 Broker 恢复后重新连接');
  await platform.subscribeAsync([up(nodeA),up(nodeB),prefix(nodeB)+'/up/status'],{qos:1});
  await publish(command('805','SELF_CHECK',{}));
  assert.equal((await check('805')).payload.engineHealth,'HEALTHY');

  const rule={name:'steer-88',when:{source,types:['fixture.ready']},cwd:home,to:'fixture'};
  const candidate=Buffer.from(JSON.stringify({bindings:[{bindingId:'88',agentKey:'fixture',workerKey:worker,rule}]}));
  const release=command('806','APPLY_CONFIG',{releaseId:'806',kind:'RULE',generation:'1',baseGeneration:'0',
    baseHash:digest(initial),candidateHash:digest(candidate),contentBase64:candidate.toString('base64')});
  const expired=command('812','APPLY_CONFIG',{...release.payload,releaseId:'812'},-1000);
  await publish(expired);
  await publish(release);
  await until(()=>returned('806','CONFIG_WRITTEN'),'缺少写入证明');
  const loaded=await until(()=>returned('806','CONFIG_LOADED'),'缺少原生加载证明');
  assert.ok(!returned('812','CONFIG_WRITTEN'));
  assert.ok(!returned('812','CONFIG_LOADED'));
  await publish(release);
  await until(()=>messages.filter(row=>row.body.operationId==='806'&&row.body.type==='CONFIG_LOADED').length===2,
    '重复发布未收到同一证明');
  assert.equal(messages.filter(row=>row.body.operationId==='806'&&row.body.type==='CONFIG_LOADED')[1].body.payload.fileHash,
    loaded.payload.fileHash);
  await call('/v1/events',sourceKey,{id:'fixture-rule-event',type:'fixture.ready',subject:'fixture'})
  const job=(await call('/v1/work?claim=verified&capacity=1&wait=0',workerKey)).job;
  assert.equal(job.context.events[0].subject,'fixture');

  // 保留同一证书与连接；在 Broker 移除 A 的主题授权，B 应可继续自检。
  execFileSync('docker',['cp',join(certificateDirectory,'acl-revoked'),container+':/mosquitto/config/acl']);
  execFileSync('docker',['kill','--signal=HUP',container],{stdio:'ignore'});
  await delay(250);
  const revoked={type:'revoked-probe',operationId:'807'};
  await a.publishAsync(up(nodeA),JSON.stringify(revoked),{qos:1}).catch(()=>{});
  await publish(command('808','SELF_CHECK',{}));
  assert.equal((await check('808')).payload.engineHealth,'HEALTHY');
  assert.ok(!messages.some(row=>row.body.operationId==='807'));
  console.log('真实 TLS Broker 验证错主题隔离、撤掉 A 主题后 B 仍正常、自检正常/异常/超时/恢复、进程暂停、过期操作、Broker 重启及配置真实领取。');
} finally {
  await platform.endAsync(true); await a.endAsync(true);
  node.kill('SIGCONT');
  node.kill('SIGTERM');
  for (const server of [native,healthEndpoint]) {
    server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));
  }
  if (runtime.db.isOpen) runtime.db.close();
}
