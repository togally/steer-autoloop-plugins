import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {dir,manifest,store} from '../steer-engine-management/lab/files.mjs';
import {execute} from '../steer-engine-management/lab/lead.mjs';
import {primaryHandler} from '../steer-engine-management/primary-worker.mjs';
import {PrimaryWorker} from '../steer-engine-management/lab/worker.mjs';

const catalog={revision:'v1',roles:['lead','qa','review'].map(name=>({name,promptKey:'steer-'+name+'-role',
  prompt:'本机核验',skills:[],promptVersion:'v1'}))};
const entry='site/client/index.html';
const project={entry,mode:'formal',revision:'v1',parts:['site'],delivery:'web',
  repositories:[{path:'site',targets:[{dir:'client',tool:'web'}]}]};
const cases=[{name:'选中',steps:[{op:'click',target:'#choose'},{op:'visible',target:'#done'}]}];
const pass={status:'pass',summary:'通过'};
const webPass={...pass,runs:[375,1280].map(width=>({width,status:'pass',index:0,steps:2}))};
const unavailable={status:'skip',summary:'浏览器未就绪。Chrome 启动超时，Edge 沙箱权限不足，Chromium 未安装。'};
const command=(action,taskId,extra={})=>({id:randomUUID(),action,taskId,expires:Date.now()+60000,...extra});

function fixture(t){
  const home=realpathSync.native(mkdtempSync(join(tmpdir(),'primary-recovery-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const id=randomUUID(),root=dir(join(home,'tasks',id)),cwd=dir(join(root,'work'));
  writeFileSync(join(dir(join(cwd,'site','client')),'index.html'),'<p>已完成的候选</p>');
  const task={id,catalog,lead:'lead',protocol:2,scope:'formal',status:'running',project,
    messages:[{role:'user',text:'单页工具'}],inputSeq:1,suite:{input:1,cases},reviewInput:1,
    requests:{},files:manifest(cwd),threads:{},checks:0,agents:[],pending:[],version:0,timing:{retries:0,resumes:0}};
  const signal=new AbortController();
  const run=(browser,extra={})=>execute({task,cwd,browser,signal:signal.signal,save(){},stream(){},control(){},
    invoke:async({prompt,readOnly})=>{
      assert.equal(readOnly,true);
      assert.match(prompt,/岗位 review v1/);
      return {threadId:'review',text:'独立核验通过\nLAB PASS'};
    },verifyProject:async()=>pass,...extra});
  const load=async(invoke=async()=>{throw Error('不应调用岗位');})=>{
    store(join(root,'task.json'),task);
    const worker=new PrimaryWorker({production:true,home,readCatalog:async()=>catalog,notify(){},
      invoke,prepareProject:async()=>task.project,verifyProject:async()=>pass});
    await worker.init();
    return worker;
  };
  return {task,cwd,signal,run,load};
}

test('整单浏览器跳过后自动复检，不重复开发，核验通过才返回同版预览与文件摘要',async t=>{
  const {task,run,load}=fixture(t);
  let checks=0;
  await run(async args=>{
    assert.equal(args.entryName,entry);
    assert.deepEqual(args.cases,cases);
    return checks++?webPass:unavailable;
  });
  assert.equal(task.status,'review');
  assert.equal(task.timing.retries,1);
  assert.equal(task.repairs,undefined);
  assert.deepEqual(task.proofs.map(p=>p.status),['skip','pass','pass']);
  assert.equal(task.agents.length,1);
  const worker=await load();
  const view=()=>worker.snapshot().tasks[0];
  assert.equal(view().previewEntry,entry);
  assert.equal(view().files[0].digest,task.files[0].digest);
  const status=primaryHandler({home:worker.home,connection:{workerKey:'node',engineId:'101'},
    signal:new AbortController().signal,open:async()=>({worker})});
  const frames=[];
  await status({schemaVersion:1,type:'RD_PRIMARY',requestId:randomUUID(),sessionId:randomUUID(),expiresAt:Date.now()+30000,
    prompt:JSON.stringify({action:'status',ownerKey:'b'.repeat(64),taskId:task.id})},async f=>frames.push(f));
  const reply=JSON.parse(frames.at(-1).text);
  assert.equal(reply.task?.previewEntry,entry,reply.error);
  assert.equal(reply.task.files[0].digest,task.files[0].digest);
  await worker.handle(command('task.approve',task.id,{version:1}));
  assert.equal(view().previewEntry,entry);
  for(const change of [
    t=>t.status='failed',t=>t.reviewDigest='',t=>t.browser.runs.pop(),t=>t.browser.entry='other.html',
    t=>t.verification.input++,t=>t.verification.status='skip',t=>t.files[0].digest='stale'
  ]){
    const edited=structuredClone(task);
    change(edited);
    worker.tasks.set(task.id,edited);
    assert.equal(view().previewEntry,undefined);
  }
  await worker.close();
});

test('持续缺工具保留原单，重启后只从未通过的网页操作继续',async t=>{
  const {task,run}=fixture(t);
  await assert.rejects(run(async()=>unavailable),/网页操作检查自动复检.*Edge 沙箱权限不足/);
  assert.equal(task.proofs.length,2);
  assert.equal(task.agents.length,0);
  assert.equal(task.version,0);
  assert.equal(task.reviewInput,1);
  await run(async()=>webPass);
  assert.equal(task.status,'review');
  assert.equal(task.timing.retries,1);
  assert.deepEqual(task.proofs.map(p=>p.status),['skip','skip','pass','pass']);
  assert.equal(task.agents.length,1);
});

test('等待复检时撤销、改动文件或追加要求，都不运行旧场景',async t=>{
  for(const action of ['abort','write','input']){
    const {task,cwd,signal,run}=fixture(t);
    let calls=0;
    const check=run(async()=>{calls++;return unavailable;},{save(){
      if(!task.phase.includes('正在自动复检'))return;
      if(action==='abort')signal.abort();
      if(action==='write')writeFileSync(join(cwd,entry),'已修改');
      if(action==='input'){
        task.inputSeq++;
        task.messages.push({role:'user',text:'补充需求'});
      }
    },invoke:async({prompt})=>{
      assert.match(prompt,/补充需求/);
      return {threadId:'lead',text:'请核对\nLAB {"action":"ask"}'};
    }});
    if(action==='input'){await check;assert.equal(task.status,'waiting');}
    else await assert.rejects(check,action==='abort'?{name:'AbortError'}:/自动复检前交付文件已变化/);
    assert.equal(task.proofs.length,1);
    assert.equal(calls,1);
    assert.equal(task.version,0);
  }
});

test('失败原单允许补充，主岗获得最新意见与安全原因，消息重放不重复执行',async t=>{
  const {task,run,load}=fixture(t);
  await assert.rejects(run(async()=>({status:'skip',summary:'本机错误 C:/hidden/Bearer secretdata123456'})),
    /工具未就绪/);
  assert.doesNotMatch(JSON.stringify(task.proofs),/hidden|secretdata/);
  task.status='failed';task.error='网页检查失败，已保留现场';
  let leads=0;
  const worker=await load(async({prompt,readOnly})=>{
    assert.equal(readOnly,true);
    assert.match(prompt,/岗位 lead v1/);
    assert.match(prompt,/保留原版，先解释/);
    assert.match(prompt,/网页检查失败，已保留现场/);
    assert.doesNotMatch(prompt,/hidden|secretdata/);
    leads++;
    return {threadId:'lead',text:'我先解释原因\nLAB {"action":"ask"}'};
  });
  const reply=command('task.message',task.id,{text:'保留原版，先解释'});
  await assert.rejects(worker.handle({...reply,automated:true}),/已变化/);
  await worker.handle(reply);
  await worker.active.get(task.id)?.done;
  await worker.handle(reply);
  const result=worker.tasks.get(task.id);
  assert.equal(leads,1);
  assert.equal(result.inputSeq,2);
  assert.equal(result.status,'waiting',result.error);
  assert.equal(result.version,0);
  assert.deepEqual(result.files,task.files);
  assert.deepEqual(result.suite,task.suite);
  assert.equal(result.messages.at(-1).text,'我先解释原因');
  await worker.close();
});
