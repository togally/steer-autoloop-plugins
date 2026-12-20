import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,readdir,readFile,realpath,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {prepareFieldProof,fieldInstructions} from '../steer-engine-management/rd-field-proof.mjs';
import {git} from '../steer-engine-management/development-github.mjs';
import {qualityRules} from '../steer-engine-management/development-preflight.mjs';
import {captureInputs} from '../steer-engine-management/rd-draft.mjs';
import {prepareChecks,validateChecks,EnvironmentUnavailable} from '../steer-engine-management/rd-checks.mjs';
import {sourceDigest} from '../steer-engine-management/rd-java.mjs';

const exec=promisify(execFile);
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const policy=key=>({version:'1',skill:[10,11].includes(key)?'@role/steer-branch-management':'@role/steer-branch-integration'});
const report=()=>({outcome:'completed',files:[{name:'docs/example/reports/自测.md',sha256:hash('报告')}]});
async function fixture(t,key=12){
  const base=await realpath(await mkdtemp(join(tmpdir(),'steer-verify-java-')));
  const cwd=join(base,'workspace'),prefix='code/example/app';
  const repo={prefix,dir:join(cwd,prefix),meta:join(base,'meta'),kind:'code'};
  const quality={version:1,kind:'general',targets:[],due:[]};
  const input={authorizedAction:false,githubDelivery:true,handoff:{version:'1'},branchPolicy:policy(key),quality,
    config:{type:'rd.role.qa',stepType:'rd.verify',key}};
  const scope={cwd,repos:[repo],input};
  t.after(async()=>{scope.verification?.close();await rm(base,{recursive:true,force:true});});
  await mkdir(repo.dir,{recursive:true});
  await mkdir(repo.meta);
  await writeFile(join(repo.dir,'pom.xml'),'pom');
  await git(repo,'init','--template=');
  await git(repo,'add','-A');
  if(![10,11].includes(key))repo.tree=await git(repo,'write-tree');
  const job={rule:{prompt:''}};
  const run=(...args)=>exec('/bin/sh',['.steer-verify.sh',prefix,...args],{cwd,timeout:8000});
  const drivers={
    probeJava:async()=>({ok:true}),
    checkJava:async dir=>({ok:true,summary:'原件测试通过',files:new Map([['pom.xml',hash(await readFile(join(dir,'pom.xml')))]])})
  };
  const open=async()=>{
    qualityRules(input);
    scope.verification=await prepareChecks(scope,job,{drivers});
    await captureInputs(scope);
    return scope.verification;
  };
  return {scope,input,repo,job,drivers,open,run};
}

test('自测、用例设计、执行、联调及回归只按需复测，不占用 Java 环境，不采信模型自报结果',async t=>{
  for(const key of [10,11,12,14,22,23]){
    const {scope,input,repo,job,drivers,open}=await fixture(t,key);
    if(key===23)input.config={type:'rd.verify',key};
    drivers.probeJava=async()=>({ok:false,summary:'尚未就绪'});
    const check=await open();
    assert.equal(check.plan.required,false);
    assert.equal(check.plan.kind,'java');
    assert.ok(job.rule.prompt.includes('sh .steer-verify.sh "'+repo.prefix+'"'));
    assert.match(job.rule.prompt,/按需选用/);
    assert.doesNotMatch(job.rule.prompt,/已就绪/);
    const result={...report(),checks:{kind:'java',passed:true}};
    validateChecks(scope,result,false);
    assert.equal(result.checks,undefined);
  }
});

test('文档、只读、授权、非验证步骤、分支策略错配和未跟踪 pom 均不开放',async t=>{
  const {scope,input,repo,job,drivers}=await fixture(t);
  for(const patch of [{quality:{...input.quality,documentScope:true}},{documentationDelivery:1},{authorizedAction:true},
    {codeDelivery:1},{authorization:{}},{readOnly:true},{review:{}},{repair:{}},{analysis:true},{quality:undefined},
    {config:{type:'rd.verify',key:46}},{config:{type:'rd.design',key:12}},{branchPolicy:policy(10)}]){
    assert.equal(await prepareChecks({...scope,input:{...input,...patch}},job,{drivers}),undefined);
  }
  for(const due of [undefined,null,{},[null],[{}],[{kind:'java'}]]){
    const quality={...input.quality,due};
    assert.equal(await prepareChecks({...scope,input:{...input,quality}},job,{drivers}),undefined);
  }
  assert.equal(await prepareChecks({...scope,inquiry:{}},job,{drivers}),undefined);
  repo.kind='docs';
  assert.equal(await prepareChecks(scope,job,{drivers}),undefined);
  repo.kind='code';
  await git(repo,'rm','--cached','pom.xml');
  assert.equal(await prepareChecks(scope,job,{drivers}),undefined);
  assert.equal(job.rule.prompt,'');
});

test('明确要求 Java 的验证任务才预检并要求凭据，既有开发与代码评审门禁不变',async t=>{
  for(const quality of [{kind:'java'},{kind:undefined,due:[{kind:'java',id:'1',title:'失败重试',action:'复验'}]}]){
    const {scope,input,open,drivers}=await fixture(t);
    Object.assign(input.quality,quality);
    drivers.probeJava=async()=>({ok:false,summary:'环境缺失'});
    await assert.rejects(open(),EnvironmentUnavailable);
    drivers.probeJava=async()=>({ok:true});
    assert.equal((await open()).plan.required,true);
    assert.throws(()=>validateChecks(scope,report(),false),/尚未完成实测/);
  }
  for(const key of [8,13,32]){
    const {input,open,drivers}=await fixture(t);
    input.config={type:key===32?'rd.review':'rd.develop',key};
    drivers.probeJava=async()=>({ok:false,summary:'环境缺失'});
    await assert.rejects(open(),EnvironmentUnavailable);
  }
});

test('只交测试报告也要按合并树原始字节验收，拒绝参数扩展、偷换内容和事后改交',async t=>{
  const {scope,repo,job,open,run}=await fixture(t,22);
  await open();
  assert.match(job.rule.prompt,/不能替代真实联调/);
  await assert.rejects(run('参数'));
  await writeFile(join(repo.dir,'pom.xml'),'临时改写');
  await assert.rejects(run(),error=>/检出内容不一致/.test(error.stdout));
  await writeFile(join(repo.dir,'pom.xml'),'pom');
  assert.throws(()=>validateChecks(scope,report(),false),/尚未完成实测/);
  await run();
  const result=report();
  validateChecks(scope,result,false);
  assert.equal(result.checks.passed,true);
  assert.equal(result.checks.summary,'原件测试通过');
  result.files.push({name:repo.prefix+'/pom.xml',sha256:hash('未测试内容')});
  assert.throws(()=>validateChecks(scope,result,false),/尚未完成实测/);
});

test('主动使用后 Java 失败不能靠无代码清单蒙混，保留失败证据直到同一仓库复测通过',async t=>{
  const {scope,drivers,open,run}=await fixture(t,10);
  const success=drivers.checkJava;
  await open();
  await run();
  const earlier=report();
  validateChecks(scope,earlier,false);
  assert.equal(earlier.checks.passed,true);
  drivers.checkJava=async dir=>({ok:false,code:'TEST',summary:'断言未通过',sourceDigest:sourceDigest((await success(dir)).files)});
  await assert.rejects(run(),error=>/断言未通过/.test(error.stdout));
  assert.throws(()=>validateChecks(scope,earlier,false),/实测未通过。断言未通过/);
  assert.equal(earlier.checks,undefined);
  const blocked={...report(),outcome:'blocked'};
  validateChecks(scope,blocked,true);
  assert.equal(blocked.checks.passed,false);
  assert.equal(blocked.checks.missing,undefined);
  drivers.checkJava=success;
  await run();
  const result=report();
  validateChecks(scope,result,false);
  assert.equal(result.checks.passed,true);
});

test('节点仅为可实测 Java 的测试岗位提供规范，保留明确选择、排除文档和非 Java 项目',async t=>{
  const {javaTestGuide}=await import('../steer-engine-management/rd-checks.mjs');
  for(const key of [10,11,12,14,22,23]){
    const {scope,repo,input}=await fixture(t,key);
    assert.equal(await javaTestGuide(scope),true);
    for(const patch of [{javaStandards:false},{effectiveSkill:'custom'},{config:{...input.config,skill:''}},
      {authorization:true},{quality:{...input.quality,documentScope:true}},{deliveryOnly:'37'},
      {quality:{...input.quality,due:[{}]}},{review:{mode:'verify'}},{repair:{}}])
      assert.equal(await javaTestGuide({...scope,input:{...input,...patch}}),false);
    await git(repo,'rm','--cached','pom.xml');
    assert.equal(await javaTestGuide(scope),false);
  }
});

test('缩进合并限定自动联调、冻结提交与原树复测，禁止在测试步骤改动代码或用模型说明代替',async t=>{
  const {canInspectIndent,markIndentCandidate,canDeliverTree}=await import('../steer-engine-management/rd-merge-guard.mjs');
  const {scope,input,repo,open,run}=await fixture(t,22);
  repo.base='a'.repeat(40);repo.before=repo.remote='b'.repeat(40);
  const request={...input,mode:'auto',branchPolicy:{...input.branchPolicy,heads:[[repo.before,repo.before]]}};
  const claim=(extra={})=>canInspectIndent({repos:[],draftWorker:true,input:{...request,...extra}},repo);
  assert.ok(claim());
  for(const extra of [{mode:'manual'},{migration:{}},{repair:{}},{authorizedAction:true},
    {quality:{version:1,documentScope:true}},{config:{type:'rd.verify',key:46}},{branchPolicy:policy(12)}])
    assert.ok(!claim(extra));
  markIndentCandidate(repo,repo.tree);
  const check=await open();
  assert.equal(check.plan.required,true);
  assert.throws(()=>validateChecks(scope,report(),false),/尚未完成实测/);
  assert.equal(canDeliverTree(repo,repo.tree),false);
  await run();
  validateChecks(scope,report(),false);
  assert.equal(canDeliverTree(repo,repo.tree),true);
  assert.equal(canDeliverTree(repo,'f'.repeat(40)),false);
  repo.base='c'.repeat(40);
  assert.equal(canDeliverTree(repo,repo.tree),false);
});

test('Java 长测结束自动带回本版独立观察，与本地测试记录分开且不占用回执',async t=>{
  const {scope,input,repo,drivers,open,run}=await fixture(t,14);
  const task=randomUUID(),id=randomUUID(),before='c'.repeat(40);
  Object.assign(scope,{home:dirname(scope.cwd),draftWorker:true,event:'401',task});
  const source={path:'example/app',branch:'main',kind:'code'};
  Object.assign(repo,source,{base:'a'.repeat(40),before});
  Object.assign(input,{task,step:6,mode:'auto',repositories:[source]});
  input.branchPolicy.heads=[[before,before]];
  input.quality.due=[{id,title:'双店库存',live:true,kind:'general',action:'核实仓库记录'}];
  await prepareFieldProof(scope);
  assert.match(fieldInstructions(scope),/暂未收到/);
  const dir=join(scope.home,'steer-node','field-proof');
  const doc=JSON.parse(await readFile(join(dir,(await readdir(dir))[0])));
  const check=drivers.checkJava;
  drivers.checkJava=async path=>{
    const result=await check(path);
    const record={version:1,key:doc.key,nonce:doc.nonce,observedAt:Date.now(),expiresAt:doc.expiresAt,
      items:[{id,passed:true,environment:'仓库现场',observation:'甲店扫描不改变乙店库存'}]};
    await writeFile(join(dir,doc.nonce+'.result.json'),JSON.stringify(record),{mode:0o600});
    return result;
  };
  const checked=await open();
  const {stdout}=await run();
  assert.match(stdout,/通过 原件测试通过/);
  assert.match(stdout,/独立实测回执[\s\S]*仓库现场｜甲店扫描不改变乙店库存/);
  assert.ok(!stdout.includes(doc.nonce));
  assert.equal(checked.evidence.get(repo.prefix).summary,'原件测试通过');
  assert.ok(!(await readdir(dir)).some(p=>p.endsWith('.claim.json')));
});
