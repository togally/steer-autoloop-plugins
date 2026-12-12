import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,realpathSync,rmSync,symlinkSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {bindWorkerRuntime,serveWorkerRuntime} from '../steer-engine-management/worker-runtime-relay.mjs';
import {isolateMailTriage} from '../steer-engine-management/worker-mqtt-bridge.mjs';
import {ruleDirectory,workerRoot} from '../steer-engine-management/worker-runtime.mjs';

test('规则使用当次根目录，历史绝对路径保持原义，目录越界和软链接被拒绝',t=>{
  const base = mkdtempSync(join(realpathSync(tmpdir()),'steer-worker-root-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const state = join(base,'instance');
  const root = join(base,'workspace-二');
  const previous = join(base,'workspace-一');
  const mail = join(root,'mail with spaces');
  mkdirSync(mail,{recursive:true});
  mkdirSync(join(previous,'mail'),{recursive:true});
  mkdirSync(state);
  symlinkSync(previous,join(root,'external'));
  const runtime = {home:state,appHome:join(base,'app'),codex:'/usr/bin/codex',
    codexHome:join(base,'codex-state'),userHome:homedir()};
  assert.equal(workerRoot(root,runtime),root);
  assert.equal(ruleDirectory(root,'~/steer-work/.steer-worker-root'),root);
  assert.equal(ruleDirectory(root,'~/steer-work/.steer-worker-root/mail with spaces'),mail);
  assert.equal(ruleDirectory(root,mail),mail);
  assert.throws(()=>ruleDirectory(root,join(previous,'mail')),{code:'INVALID_PATH'});
  assert.throws(()=>ruleDirectory(root,'~/steer-work/.steer-worker-root/../instance'),{code:'INVALID_PATH'});
  assert.throws(()=>ruleDirectory(root,'~/steer-work/.steer-worker-root/external'),{code:'DENIED'});
  assert.throws(()=>workerRoot(state,runtime),{code:'DENIED'});
  assert.throws(()=>workerRoot(join(base,'missing'),runtime),{code:'MISSING'});
});

test('实时配置及目录操作限定在原生密钥认证的 Worker，并核对修订和追踪号',async t=>{
  const controller = new AbortController();
  t.after(()=>controller.abort());
  const settings = {engineId:'101',engineEpoch:'test-epoch',clientId:'engine-instance'};
  const calls = [];
  const live = bindWorkerRuntime({settings,signal:controller.signal,
    send:async (...args)=>{calls.push(args);}});
  const fetchFrom = (key, data) => serveWorkerRuntime(new Request('http://localhost/v1/steer/worker-runtime',{
    method:data ? 'POST' : 'GET',
    headers:{authorization:'Bearer '+key},
    ...(data && {body:JSON.stringify(data)}),
  }), (kind, token) => kind === 'worker' ? {'key-a':'worker-a','key-b':'worker-b'}[token] : null);
  const expiresAt = new Date(Date.now()+30000).toISOString();
  const trace = 'a3278b7c-d588-4be5-aa51-daa0d81b0341';
  const command = {type:'WORKER_DIRECTORY',schemaVersion:1,tenant:'steer',...settings,operationId:'77',traceId:trace,
    expiresAt,payload:{workerKey:'worker-b',op:'CHECK',workingRoot:'~/steer-work',workingRootRevision:'9'}};
  assert.equal(live.directory(command),true);
  assert.equal((await fetchFrom('not-a-worker-key')).status,401);
  const inFlight = fetchFrom('key-a');
  const [request,operationId,identity,traceId] = calls[0];
  assert.equal(request,'WORKER_RUNTIME_CONFIG_REQUEST');
  assert.equal(operationId,null);
  assert.deepEqual(identity,{clientId:settings.clientId,workerKey:'worker-a'});
  const payload = {workerKey:'worker-a',revision:'9',workingRoot:'~/steer-work',
    workingRootStatus:'PENDING',confirmationTraceId:trace};
  const envelope = {...command,type:'WORKER_RUNTIME_CONFIG_SNAPSHOT',operationId:'9',traceId,payload};
  live.snapshot({...envelope,payload:{...payload,workerKey:'worker-b'}});
  live.snapshot({...envelope,engineEpoch:'previous-epoch'});
  live.snapshot(envelope);
  assert.deepEqual(await (await inFlight).json(),{...payload,directoryCommands:[]});
  const proof = {revision:'9',confirmationTraceId:trace,status:'CONFIRMED'};
  assert.equal((await fetchFrom('key-b',proof)).status,400);
  assert.equal((await fetchFrom('key-a',{...proof,revision:'8'})).status,400);
  assert.equal((await fetchFrom('key-a',proof)).status,200);
  const [result,revision,report] = calls[1];
  assert.equal(result,'WORKER_RUNTIME_CONFIG_RESULT');
  assert.equal(revision,'9');
  assert.equal(report.workerKey,'worker-a');
  const directoryWorker = fetchFrom('key-b');
  live.snapshot({...envelope,traceId:calls[2][3],payload:{...payload,workerKey:'worker-b'}});
  assert.deepEqual((await (await directoryWorker).json()).directoryCommands,[command]);
  const directoryProof = {kind:'directory',operationId:'77',traceId:trace,op:'CHECK',result:'MISSING',
    checkedAt:new Date().toISOString(),canonicalPath:'/home/worker-b/steer-work/example'};
  assert.equal((await fetchFrom('key-a',directoryProof)).status,400);
  assert.equal((await fetchFrom('key-b',directoryProof)).status,200);
  assert.equal(calls[3][0],'WORKER_DIRECTORY_RESULT');
  assert.equal(calls[3][2].workerKey,'worker-b');
});

test('GLM 密文只应答申请该配置的 Worker，回执绑定修订和追踪号',async t=>{
  const controller = new AbortController();
  t.after(()=>controller.abort());
  const settings = {engineId:'101',engineEpoch:'test-epoch',clientId:'engine-instance'};
  const calls = [];
  const live = bindWorkerRuntime({settings,signal:controller.signal,send:async (...args)=>{calls.push(args);}});
  const fetchFrom = (worker,body) => serveWorkerRuntime(new Request('http://localhost/v1/steer/worker-runtime',{
    method:body ? 'POST' : 'GET',headers:{authorization:'Bearer '+worker},
    ...(body && {body:JSON.stringify(body)}),
  }),(_,key)=>key === 'invalid' ? null : key);
  const key = 'fixturePublicKey';
  assert.equal((await fetchFrom('invalid',{kind:'glmFetch',publicKey:key})).status,401);
  const pending = fetchFrom('worker-a',{kind:'glmFetch',publicKey:key});
  await new Promise(resolve=>setImmediate(resolve));
  const [type,,identity,traceId] = calls[0];
  assert.equal(type,'WORKER_RUNTIME_CONFIG_REQUEST');
  assert.deepEqual(identity,{clientId:settings.clientId,workerKey:'worker-a',glmPublicKey:key});
  const payload = {workerKey:'worker-a',revision:'9',workingRoot:'~/steer-work',
    workingRootStatus:'CONFIRMED',confirmationTraceId:traceId,glm:{revision:'2',sealedKey:'x'.repeat(512)}};
  const snapshot = {type:'WORKER_RUNTIME_CONFIG_SNAPSHOT',schemaVersion:1,tenant:'steer',...settings,
    operationId:'9',traceId,expiresAt:new Date(Date.now()+10000).toISOString(),payload};
  live.snapshot(snapshot);
  assert.deepEqual(await (await pending).json(),{glm:{...payload.glm,traceId}});
  const result = {kind:'glmResult',revision:'2',traceId,status:'READY'};
  assert.equal((await fetchFrom('worker-b',result)).status,400);
  assert.equal((await fetchFrom('worker-a',{...result,revision:'1'})).status,400);
  assert.equal((await fetchFrom('worker-a',result)).status,200);
  assert.deepEqual(calls[1],['WORKER_GLM_RESULT','2',
    {clientId:settings.clientId,workerKey:'worker-a',revision:'2',status:'READY'},traceId]);
  const plain = fetchFrom('worker-b');
  live.snapshot({...snapshot,traceId:calls[2][3],payload:{...payload,workerKey:'worker-b'}});
  assert.equal(Object.hasOwn(await (await plain).json(),'glm'),false);

  const model = fetchFrom('worker-a',{kind:'modelProviderFetch',provider:'minimax',publicKey:key});
  await new Promise(resolve=>setImmediate(resolve));

  const miniMaxTrace = calls[3][3];
  const modelProvider = {revision:'2',sealedKey:'a'.repeat(512),iv:'b'.repeat(16),ciphertext:'c'.repeat(24)};
  live.snapshot({...snapshot,traceId:miniMaxTrace,payload:{...payload,modelProvider}});
  assert.deepEqual(await (await model).json(),{modelProvider:{...modelProvider,traceId:miniMaxTrace}});
  const modelResult = {kind:'modelProviderResult',provider:'minimax',revision:'2',traceId:miniMaxTrace,status:'READY'};
  assert.equal((await fetchFrom('worker-a',{...modelResult,provider:'glm'})).status,400);
  assert.equal((await fetchFrom('worker-a',modelResult)).status,200);
  assert.deepEqual(calls[4],['WORKER_MODEL_PROVIDER_RESULT','2',
    {clientId:settings.clientId,workerKey:'worker-a',revision:'2',status:'READY',provider:'minimax'},miniMaxTrace]);
});

test('单封邮件分诊隔离其他未结卡片，续办和其他来源保留原上下文',()=>{
  const mail = {source:'steer-mail',type:'mail.received'};
  const open = [{card:4,title:'另一封信的提醒'}];
  const context = {events:[mail],open,answers:[],timers:[]};
  isolateMailTriage(context);
  assert.deepEqual(context.open,[]);
  assert.deepEqual(context.events,[mail]);
  for (const fields of [
    {events:[mail,mail]}, {answers:[{card:4}]}, {timers:[{key:'due'}]},
    {events:[{...mail,source:'other'}]}, {events:[{...mail,type:'mail.reply.drafted'}]},
  ]) {
    const job = {...context,open,...fields};
    isolateMailTriage(job);
    assert.equal(job.open,open);
  }
});
