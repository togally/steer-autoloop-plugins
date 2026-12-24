import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {dir,manifest,store} from '../steer-engine-management/lab/files.mjs';
import {digest} from '../steer-engine-management/lab/lead.mjs';
import {projectHooks,validatePlan} from '../steer-engine-management/lab/project.mjs';
import {webEvidence} from '../steer-engine-management/lab/integration.mjs';
import {stageCandidate} from '../steer-engine-management/lab/candidate.mjs';
import {checkBrowser} from '../steer-engine-management/lab/browser-check.mjs';
import {LabWorker} from '../steer-engine-management/lab/worker.mjs';

const entry='sample/client/www/index.html';
const web={tool:'web',dir:'client/www'},docs={tool:'docs',dir:'guide'};
const repo={path:'sample',branch:'trunk',purpose:'测试交付',targets:[web,docs]};
const click={op:'click',target:'#toggle'};
const cases=[
  {name:'展开',steps:[click,{op:'text',target:'#state',value:'开'}]},
  {name:'恢复',steps:[click,click,{op:'text',target:'#state',value:'关'}]}
];
const runs=[375,1280].flatMap(width=>cases.map(({steps},index)=>({index,width,steps:steps.length,status:'pass'})));
const proof=files=>({input:2,status:'pass',entry,digest:digest(files),caseDigest:digest(cases),runs});
function temp(t){
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'lab-web-proof-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

test('网页计划锁定唯一入口，不能借网页跳过原生构建或改用文档入口',()=>{
  const validate=(targets,extra)=>validatePlan({delivery:'web',repositories:[{...repo,targets}],
    checklist:['切换状态'],instructions:'本地隔离',...extra});
  assert.equal(validate([web,docs]).entry,entry);
  assert.equal(validate([{...web,dir:'.'}]).entry,'sample/index.html');
  for(const targets of [[docs],[web,{...web,dir:'other'}],[web,{tool:'java',dir:'server'}],[web,{tool:'ios',dir:'phone'}]])
    assert.throws(()=>validate(targets),/唯一网页入口/);
  assert.throws(()=>validate([web],{delivery:'files'}),/唯一网页入口/);
  assert.throws(()=>validate([web,docs],{entry:'sample/guide/index.html'}),/网页交付入口/);
  assert.throws(()=>validate([web],{planDigest:'frozen'}),/网页交付入口/);
});

test('网页回执按本轮、入口、文件、场景及两种宽度逐一绑定，重复成功不能覆盖缺口',()=>{
  const files=[{name:entry,digest:'original'}];
  const task={inputSeq:2,project:{entry},files,suite:{input:2,cases},browser:proof(files)};
  assert.equal(webEvidence(task),true);
  assert.equal(webEvidence(task,[{name:entry,digest:'edited'}]),false);
  for(const change of [
    t=>delete t.browser,t=>t.inputSeq++,t=>t.suite.input--,t=>t.browser.input--,
    t=>t.browser.status='skip',t=>t.browser.entry='sample/guide/index.html',
    t=>t.suite.cases[0].steps[1].value='改',t=>t.browser.runs.pop(),
    t=>t.browser.runs[0]=t.browser.runs[2],t=>t.browser.runs[0].status='fix',
    t=>t.browser.runs[0].steps--,t=>t.browser.runs[0].width=390,
    t=>t.browser.runs[0]=null,
    t=>{
      t.suite.cases[0].steps=[];
      t.browser.caseDigest=digest(t.suite.cases);
      for(const row of t.browser.runs)if(row.index===0)row.steps=0;
    }
  ]){
    const edited=structuredClone(task);
    change(edited);
    assert.ok(!webEvidence(edited),change.toString());
  }
});

test('隔离网页从交接到提交、导出与审批均核实场景回执',async t=>{
  const home=temp(t);
  const role={name:'负责人',prompt:'按要求交付',skills:[]};
  const task={id:randomUUID(),scope:'rehearsal',lead:role.name,catalog:{revision:'r1',roles:[role]},
    inputSeq:2,messages:[{role:'user',text:'切换状态'},{role:'user',text:'再次点击恢复'}],
    suite:{input:2,cases},threads:{},requests:{},agents:[]};
  const root=dir(join(home,'tasks',task.id)),cwd=dir(join(root,'work'));
  store(join(home,'project.json'),{version:1,instructions:'本机隔离'});
  const options={task,cwd,signal:new AbortController().signal,save(){}};
  const {prepareProject,verifyProject}=projectHooks(home);
  const plan={repositories:[repo],basis:{reason:'统一管理',skills:[]},checklist:['可切换并恢复']};
  task.project=await prepareProject({...options,invoke:async o=>o.independent?
    {threadId:'audit',text:JSON.stringify({verdict:'pass',reason:'符合要求'})}:
    {threadId:'lead',text:JSON.stringify(plan)}});
  assert.equal(task.project.entry,entry);
  writeFileSync(join(dir(join(cwd,'sample','guide')),'index.html'),'<p>文档入口</p>');
  const webDir=dir(join(cwd,'sample','client','www'));
  writeFileSync(join(webDir,'copy.html'),'<p>历史入口</p>');
  const verify=handoff=>verifyProject({...options,files:manifest(cwd),handoff});
  assert.match((await verify()).summary,/缺少可预览/);
  writeFileSync(join(webDir,'index.html'),'<p>交付入口</p>');
  const handoff=await verify(['sample/client/www']);
  assert.equal(handoff.status,'pass');
  assert.equal(handoff.commits,undefined);
  assert.match((await verify()).summary,/缺少本轮/);
  const files=manifest(cwd);
  // 工具替身只验证回执绑定。真实双宽度浏览器操作另测。
  task.browser=proof(files);
  const result=await verify();
  assert.equal(result.status,'pass',result.summary);
  assert.equal(result.commits.length,1);
  Object.assign(task,{files,status:'review',version:1,reviewDigest:digest(files),
    verification:{...result,input:2,digest:digest(files)}});
  const file=join(root,'task.json');
  const stage=()=>stageCandidate({home,id:task.id,version:1,out:join(home,'exports')});
  store(file,task);
  assert.deepEqual(manifest(stage().src),files);
  store(file,{...task,browser:{...task.browser,runs:runs.slice(1)}});
  assert.throws(stage,/网页证据/);
  const worker=new LabWorker({home,readCatalog:async()=>task.catalog,notify(){}});
  await worker.init();
  await assert.rejects(worker.handle({id:randomUUID(),taskId:task.id,action:'task.approve',
    version:1,expires:Date.now()+60000}),/网页证据/);
  assert.equal(worker.tasks.get(task.id).status,'review');
  await worker.close();
});

test('隔离浏览器实际选择嵌套入口，完整双宽度操作可交接',{timeout:95000},async t=>{
  const cwd=temp(t);
  writeFileSync(join(dir(join(cwd,'sample','guide')),'index.html'),'<p>说明入口</p>');
  writeFileSync(join(dir(join(cwd,'sample','client','www')),'index.html'),
    '<!doctype html><meta charset=utf-8><button id="toggle">切换</button><p id="state">关</p>'+
    '<script>const s=document.querySelector("#state");document.querySelector("#toggle").onclick=()=>{s.textContent=s.textContent==="开"?"关":"开"}</script>');
  const files=manifest(cwd);
  const actual=await checkBrowser({cwd,files,cases,entryName:entry});
  if(actual.status==='skip')return t.skip(actual.summary);
  assert.equal(actual.status,'pass',actual.summary);
  assert.deepEqual(actual.runs,runs);
  assert.equal(webEvidence({inputSeq:2,project:{entry},files,suite:{input:2,cases},browser:{...proof(files),...actual}}),true);
});

test('正式网页交付先实测节点，故障时不建仓，恢复后沿用本单原计划',async t=>{
  const home=temp(t);
  const role={name:'负责人',prompt:'按要求交付',skills:[]};
  const task={id:randomUUID(),scope:'formal',lead:role.name,catalog:{revision:'r1',roles:[role]},
    inputSeq:1,messages:[{role:'user',text:'切换状态'}],threads:{}};
  const root=dir(join(home,'tasks',task.id)),cwd=dir(join(root,'work'));
  store(join(home,'project.json'),{version:1,instructions:'本机隔离'});
  const plan={repositories:[repo],basis:{reason:'统一管理',skills:[]},checklist:['可切换并恢复']};
  let count=0;
  const {prepareProject}=projectHooks(home,{production:true,probe:async()=>count++?
    {status:'pass',summary:'通过'}:{status:'skip',summary:'权限不足'}});
  const options={task,cwd,signal:new AbortController().signal,save(){},invoke:async o=>o.independent?
    {threadId:'audit',text:JSON.stringify({verdict:'pass',reason:'符合要求'})}:
    {threadId:'lead',text:JSON.stringify(plan)}};
  await assert.rejects(prepareProject(options),/权限不足/);
  assert.equal(existsSync(join(root,'repositories')),false);
  assert.equal(task.proposal.entry,entry);
  const project=await prepareProject({...options,invoke:()=>assert.fail('重复立项')});
  assert.equal(project.receipt.local,true);
  assert.equal(count,2);
});

test('关页重开与存储故障必须各有双宽度实测回执',()=>{
  const suite=structuredClone(cases);
  suite[0].steps[0]={op:'reopen'};
  suite[1].storageFault='quota';
  const browser={...proof([]),caseDigest:digest(suite),runs:structuredClone(runs)};
  const task={inputSeq:2,project:{entry},files:[],suite:{input:2,cases:suite},browser};
  assert.equal(webEvidence(task),false);
  for(const run of browser.runs){
    if(run.index===0)run.reopened=true;
    else run.storageFault='quota';
  }
  assert.equal(webEvidence(task),true);
  browser.runs[3].storageFault='read';
  assert.equal(webEvidence(task),false);
  browser.runs[3].storageFault='quota';
  delete browser.runs[0].reopened;
  assert.equal(webEvidence(task),false);
});
