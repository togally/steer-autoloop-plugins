import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {dir,manifest,store,hash} from '../steer-engine-management/lab/files.mjs';
import {stageCandidate,packageJava,buildCandidate} from '../steer-engine-management/lab/candidate.mjs';
import {digest} from '../steer-engine-management/lab/lead.mjs';
import {projectHooks,validatePlan} from '../steer-engine-management/lab/project.mjs';

const sample={layout:'multirepo',repositories:[
  {kind:'docs',path:'atlas-docs',branch:'develop',tool:'docs',purpose:'文档'},
  {kind:'code',path:'atlas-ios',branch:'develop',tool:'ios',purpose:'移动端'},
  {kind:'code',path:'atlas-service',branch:'develop',tool:'java',purpose:'服务端'}
],instructions:'试验',checklist:['能保存']};
test('开工前拒绝空计划、越界和名称冲突',()=>{
  const [docs,client]=sample.repositories;
  for(const list of [[client],[docs]])assert.doesNotThrow(()=>validatePlan({...sample,repositories:list}));
  for(const list of [[],[client,{...docs,path:'Atlas-IOS'}],[docs,{...client,path:'../oops'}],[client,{...docs,path:'AUX'}]])
    assert.throws(()=>validatePlan({...sample,repositories:list}));
});
test('规划决定仓名、编译不过不入仓、重复回执幂等、变更单独保存、基线不外传',async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'lab-repo-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const task={id:randomUUID(),scope:'rehearsal',lead:'主管',catalog:{revision:'v1',roles:[{name:'主管',skills:[],prompt:'规划'}]},
    messages:[{role:'user',text:'图册'}],threads:{}};
  const root=dir(join(home,'tasks',task.id)),cwd=dir(join(root,'work')),signal=new AbortController().signal;
  store(join(home,'project.json'),{version:1,instructions:'图册基线',references:[{name:'seed.txt',digest:hash('first')}]});
  writeFileSync(join(dir(join(home,'baseline')),'seed.txt'),'first');
  let calls=0,compiles=false;
  const run=async()=>({status:compiles?'pass':'fix',summary:'验证'});
  let integration=false,pairCalls=0;
  const pair=async ({ios,java})=>{
    ++pairCalls;
    for(const root of [ios,java]){
      assert.ok(!root.startsWith(cwd));
      assert.deepEqual(manifest(root).map(i=>i.name),['README.md']);
    }
    return {status:integration?'pass':'fix',summary:'跨仓写入和更新'};
  };
  const {prepareProject,verifyProject}=projectHooks(home,{ios:run,java:run,pair});
  const opts={task,cwd,signal,save(){},invoke:async p=>{
    assert.equal(p.readOnly,true);
    if(p.independent)return {threadId:'reader',text:JSON.stringify({verdict:'pass',reason:'符合材料'})};
    calls++;
    assert.match(p.prompt,/baseline/);
    return {threadId:'123',text:JSON.stringify({...sample,basis:{reason:'按图册项目组件组织',skills:[]},
      repositories:sample.repositories.map(({tool,kind,...row})=>({...row,targets:[{tool,dir:'.'}]})),baseline:[{source:calls===1?'invented.md':'seed.txt',
      keep:'保留封面选择',verify:'更换封面重开仍可见'}]})};
  }};
  task.project=await prepareProject(opts);
  await prepareProject(opts);
  const savedPlan=task.project;
  const oldRules=['原任务签发的规则'];
  const originalConfig={version:1,instructions:'图册基线',references:[{name:'seed.txt',digest:hash('first')}]};
  task.project={...sample,parts:savedPlan.parts,mode:savedPlan.mode,references:originalConfig.references,
    receipt:savedPlan.receipt,rules:oldRules,revision:hash(JSON.stringify([originalConfig,'v1',oldRules]))};
  assert.deepEqual((await prepareProject(opts)).rules,oldRules);
  task.project.rules=['被改写的规则'];
  await assert.rejects(prepareProject(opts),/配置已变更/);
  task.project=savedPlan;
  assert.equal(calls,2);
  assert.equal(task.project.baseline[0].source,'seed.txt');
  assert.deepEqual(task.project.receipt.verified,task.project.parts);
  assert.equal(task.messages.filter(m=>m.text.includes('已在本机建好')).length,1);
  assert.equal(task.project.parts.length,3);
  for(const {path} of sample.repositories)writeFileSync(join(cwd,path,'README.md'),'ok');
  writeFileSync(join(dir(join(cwd,'atlas-docs','doc')),'说明.md'),'验证文件'.repeat(20));
  const check=()=>verifyProject({task,cwd,signal,files:manifest(cwd)});
  assert.equal((await check()).status,'fix');
  const git=(path,...args)=>execFileSync('git',['--git-dir',join(root,'repositories',path+'.git'),...args]).toString().trim();
  assert.equal(git('atlas-docs','for-each-ref'),'');
  compiles=true;
  assert.equal((await verifyProject({task,cwd,signal,files:manifest(cwd),handoff:['atlas-ios']})).status,'pass');
  assert.equal(pairCalls,0);
  const both=()=>verifyProject({task,cwd,signal,files:manifest(cwd),handoff:['atlas-ios','atlas-service']});
  assert.equal((await both()).status,'fix');
  assert.equal((await check()).status,'fix');
  assert.equal(pairCalls,2);
  assert.equal(git('atlas-ios','for-each-ref'),'');
  integration=true;
  const beforeDocs=await both();
  assert.equal(beforeDocs.integration.status,'pass');
  assert.equal(beforeDocs.commits,undefined);
  assert.equal(git('atlas-ios','for-each-ref'),'');
  const saved=await check();
  assert.equal(saved.integration.status,'pass');
  assert.equal(saved.status,'pass');
  for(const {path,sha} of saved.commits){
    assert.equal(git(path,'rev-parse','HEAD'),sha);
    assert.ok(!git(path,'ls-tree','-r','HEAD').includes('seed.txt'));
  }
  assert.deepEqual((await check()).commits,saved.commits);
  const files=manifest(cwd);
  const job={...task,files,version:1,status:'review',inputSeq:1,reviewDigest:digest(files),
    verification:{...saved,digest:digest(files),input:1}};
  store(join(root,'task.json'),job);
  const stage={home,id:task.id,version:1,out:join(home,'exports')};
  store(join(root,'task.json'),{...job,project:{...job.project,repositories:job.project.repositories.map(r=>
    r.targets[0].tool==='ios'?{...r,targets:[{tool:'java',dir:'.'}]}:r)}});
  await assert.rejects(buildCandidate({...stage,ios:{}}),/验证目标已改变/);
  store(join(root,'task.json'),{...job,verification:{...job.verification,integration:null}});
  assert.throws(()=>stageCandidate(stage),/跨仓|联调/);
  store(join(root,'task.json'),job);
  const out=stageCandidate(stage);
  assert.deepEqual(manifest(out.src),files);
  const probeFile=join(home,'ios-ui-'+task.id+'.json');
  const probe={repo:'atlas-ios',dedicated:true,bundle:'local.example.photos',simulator:randomUUID(),
    steps:[['tap','相册'],['button','选择']]};
  store(probeFile,probe);
  assert.throws(()=>stageCandidate(stage),/交互/);
  assert.equal((await check()).status,'skip');
  const observed=projectHooks(home,{java:run,pair,ios:async ({touch})=>{
    assert.deepEqual(touch.steps,probe.steps);
    return {status:'pass',summary:'实测',touch:{status:'pass',digest:hash(JSON.stringify(touch.steps))}};
  }});
  const verified=await observed.verifyProject({task,cwd,files,signal});
  assert.equal(verified.touch.status,'pass');
  store(join(root,'task.json'),{...job,verification:{...job.verification,touch:verified.touch}});
  assert.ok(stageCandidate(stage).stage);
  store(probeFile,{...probe,steps:[['tap','相册'],['button','分享']]});
  assert.throws(()=>stageCandidate(stage),/交互/);
  rmSync(probeFile);
  assert.throws(()=>stageCandidate(stage),/交互/);
  store(join(root,'task.json'),job);
  assert.throws(()=>stageCandidate({...stage,version:2}));
  store(join(root,'task.json'),{...job,status:'running'});
  assert.throws(()=>stageCandidate(stage));
  store(join(root,'task.json'),job);
  writeFileSync(join(cwd,'atlas-ios','README.md'),'updated');
  assert.throws(()=>stageCandidate(stage));
  const second=await check();
  assert.deepEqual(second.commits.map((item,i)=>item.sha!==saved.commits[i].sha),[false,true,false]);
  assert.equal(git('atlas-ios','rev-parse','HEAD^'),saved.commits[1].sha);
  writeFileSync(join(cwd,'atlas-ios','key.pem'),'test');
  assert.equal((await check()).status,'fix');
  store(join(home,'project.json'),{version:1,instructions:'更换配置'});
  await assert.rejects(prepareProject(opts),/配置已变更/);
});

test('Java 打包只放入主类，不能混入测试代码或意外执行构建脚本',{skip:process.platform!=='darwin'},t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'lab-package-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const cwd=dir(join(root,'app'));
  writeFileSync(join(dir(join(cwd,'src/main/java')),'Demo.java'),
    'package sample; public class Demo { public static void main(String[] a){System.out.print("ok");} }');
  writeFileSync(join(dir(join(cwd,'src/test/java')),'DemoTest.java'),'INVALID');
  const {jar,main}=packageJava(cwd,root,'sample');
  assert.equal(main,'sample.Demo');
  assert.doesNotMatch(execFileSync('unzip',['-Z1',jar]).toString(),/DemoTest/);
  assert.throws(()=>packageJava(cwd,root,'sample','other.Main'));
});
