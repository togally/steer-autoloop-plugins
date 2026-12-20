import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {isolate,prepareGithub,deliver} from '../steer-engine-management/development-work.mjs';
import {digest,unpack} from '../steer-engine-management/development-bundle.mjs';
import {DeliveryError} from '../steer-engine-management/development-github.mjs';
import {BaseRecheck,canRecheck} from '../steer-engine-management/rd-base-recheck.mjs';

function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-base-recheck-')));
  const path=process.env.PATH,real=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  t.after(()=>{process.env.PATH=path;rmSync(root,{recursive:true,force:true});});
  const git=(...args)=>execFileSync(real,['-C',root,'-c','user.name=Test','-c','user.email=test@example.org',...args],
    {encoding:'utf8',stdio:'pipe',env:{...process.env,GIT_ALLOW_PROTOCOL:'file',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim();
  const commit=(name,body)=>{
    writeFileSync(join(root,'seed',name),body);
    git('-C','seed','add','.');
    git('-C','seed','commit','-m','fixture');
    return git('-C','seed','rev-parse','HEAD');
  };
  const task=randomUUID(),ref=kind=>'refs/heads/steer/'+task+'/'+kind;
  const repositories=[{kind:'code',path:'team/app',branch:'develop'},{kind:'docs',path:'team/docs',branch:'develop'}];
  git('init','-b','develop','seed');
  const original=commit('version.txt','first'),head=commit('task.md','task-change');
  for(const {path,kind} of repositories){
    git('clone','--bare','seed',path+'.git');
    git('-C',path+'.git','update-ref',ref(kind),head);
    git('-C',path+'.git','update-ref','refs/heads/develop',original);
  }
  git('-C','seed','switch','-C','upstream',original);
  const advance=version=>{
    const base=commit('version.txt',version);
    git('-C','seed','push',join(root,'team/app.git'),'HEAD:develop');
    return base;
  };
  // 所有 Git 命令仅允许临时目录内的文件协议。登录探测不会访问真实账号。
  const log=join(root,'git.log');
  writeFileSync(join(root,'git'),'#!/bin/sh\nexport GIT_ALLOW_PROTOCOL=file\necho "$@" >>"'+log+
    '"\nexec "'+real+'" -c "url.file://'+root+'/.insteadOf=https://github.com/" "$@"\n',{mode:0o700});
  writeFileSync(join(root,'gh'),'#!/bin/sh\n[ "$4" = user ] && echo test\n',{mode:0o700});
  process.env.PATH=root+':'+path;
  const due={id:randomUUID(),kind:'general',title:'核验原件',action:'检查实际检出的版本'};
  const content='本人补充，核对版本变化并按原记录复测';
  const prior={event:'490',step:20,output:JSON.stringify({summary:'上轮用例',files:[{name:'用例.txt',content,sha256:digest(content)}]})};
  const input={step:21,task,attempt:4,mode:'auto',previous:[prior],ledger:[{step:20,event:prior.event,digest:digest(prior.output)}],
    handoff:{version:'1'},githubDelivery:true,
    authorizedAction:false,config:{type:'rd.role.qa',stepType:'rd.verify',key:12,ask:false},
    branchPolicy:{skill:'@role/steer-branch-integration',version:'1',heads:repositories.map(()=>[original,head])},
    repositories,quality:{version:1,kind:'general',documentScope:true,targets:[],due:[due]}};
  const open=async (attempt=1,overrides={})=>{
    const job={attempt,session:null,rule:{prompt:''},context:{events:[{id:'steer-500'}]},
      development:structuredClone(input),...overrides};
    return prepareGithub({...isolate(root,job),home:root},job);
  };
  const uploads=[];
  const report=(scope,options={})=>{
    const version=readFileSync(join(scope.cwd,'code/team/app/version.txt'),'utf8');
    const summary='已核验文档及应用版本 '+version,evidence='已执行实际检出检查，应用版本为 '+version;
    const files=[];
    const add=(name,content)=>{
      writeFileSync(join(scope.cwd,name),content);
      files.push({name,sha256:digest(content)});
    };
    add('复测.txt',evidence+'\n'+'两仓测试记录\n'.repeat(800));
    if(options.change)add('docs/team/docs/task.md','changed');
    const item={id:due.id,kind:due.kind,title:due.title,status:'RESOLVED',evidence};
    assert.equal(readFileSync(scope.readSet.files[0].local,'utf8'),content);
    const handoff=[{event:prior.event,note:'核对上轮用例与当前版本 '+version}];
    const manifest={task,event:scope.event,outcome:'completed',evidence,files,handoff,quality:{version:1,items:[item]}};
    writeFileSync(join(scope.cwd,scope.name),JSON.stringify(manifest));
    return deliver(scope,summary,async transfer=>uploads.push(transfer),new AbortController().signal,
      {outcome:'done',summary,...options.payload});
  };
  return {open,advance,report,uploads,log,head,original,due,git,ref};
}

test('两仓集成测试仅基准更新时，首次领取在归档、上传和推送前中断，同一事件重新检出后只交新报告',async t=>{
  const {open,advance,report,uploads,log,head,due,git,ref}=fixture(t);
  const first=await open();
  const base=advance('second');
  await assert.rejects(report(first),BaseRecheck);
  const archive=join(first.doc,first.event);
  assert.equal(existsSync(archive),false);
  assert.equal(uploads.length,0);
  assert.doesNotMatch(readFileSync(log,'utf8'),/push /);
  const second=await open(2);
  assert.equal(second.event,first.event);
  assert.notEqual(second.cwd,first.cwd);
  assert.equal(second.repos[0].base,base);
  const result=JSON.parse((await report(second)).output);
  assert.equal(uploads.length,1);
  assert.equal(result.quality.items[0].id,due.id);
  assert.match(result.quality.items[0].evidence,/second/);
  const text=readFileSync(join(archive,'复测.txt'),'utf8');
  assert.match(text,/second/);
  assert.equal(result.bundle.id,uploads[0].id);
  assert.equal(unpack(uploads[0])[0].content,text);
  assert.equal(result.files[0].sha256,digest(text));
  assert.equal(result.handoff.steps,1);
  assert.equal(result.handoff.digest,digest(readFileSync(join(first.doc,'read-'+first.event+'.json'))));
  assert.equal(git('-C','team/app.git','rev-parse',ref('code')),result.github[0][1]);
  assert.equal(git('-C','team/app.git','rev-parse',ref('code')+'^2'),base);
  assert.equal(git('-C','team/docs.git','rev-parse',ref('docs')),head);
});

for(const [reason,attempt,job,options] of [
  ['第二次领取',2,{},{}],
  ['接续会话',1,{session:'existing'},{}],
  ['包含需回复的消息',1,{},{payload:{ask:['请确认版本']}}],
  ['同步修改文档仓库',1,{},{change:true}]
])test(reason+'遇到基准更新仍应停止交付，不触发重领',async t=>{
  const {open,advance,report,log}=fixture(t);
  const scope=await open(attempt,job);
  advance('second');
  await assert.rejects(report(scope,options),e=>e.constructor===DeliveryError&&/集成时基准更新/.test(e.message));
  assert.doesNotMatch(readFileSync(log,'utf8'),/push /);
});

test('第一仓基准更新且第二仓任务分支变化，不能覆盖后续处理或触发重领',async t=>{
  const {open,advance,report,git,ref,original,uploads}=fixture(t);
  const scope=await open();
  advance('second');
  git('-C','team/docs.git','update-ref',ref('docs'),original);
  await assert.rejects(report(scope),e=>e.constructor===DeliveryError&&/任务分支变化/.test(e.message));
  assert.equal(uploads.length,0);
  assert.equal(git('-C','team/docs.git','rev-parse',ref('docs')),original);
});

test('清单外的修改和取消信号均优先于基准更新',async t=>{
  const {open,advance,report,uploads}=fixture(t);
  const scope=await open();
  advance('second');
  const path=join(scope.cwd,'docs/team/docs/task.md');
  const original=readFileSync(path);
  writeFileSync(path,'unlisted');
  await assert.rejects(report(scope),/未列入清单/);
  writeFileSync(path,original);
  const cancelled=Error('已暂停交付');
  scope.checkActive=async()=>{throw cancelled;};
  await assert.rejects(report(scope),e=>e===cancelled);
  assert.equal(uploads.length,0);
  assert.equal(existsSync(join(scope.doc,scope.event)),false);
});

test('重领只允许无授权动作、无需独立实测、无未结项且各仓命中已签收版本的自动测试',async t=>{
  const {open,original}=fixture(t);
  const scope=await open();
  const {input,repos}=scope;
  const report={outcome:'completed',files:[{name:'复测.txt'}],quality:{items:[{status:'RESOLVED'}]}};
  const eligible=(fields={},data={},payload={})=>canRecheck({...scope,input:{...input,...fields}},
    {...report,...data},{outcome:'done',...payload});
  assert.ok(eligible());
  for(const fields of [{mode:'manual'},{authorizedAction:true},{authorization:'本人授权'},{workDraft:{}},{repair:{}},
    {config:{...input.config,key:10}},{quality:{...input.quality,due:[{...input.quality.due[0],live:true}]}},
    {branchPolicy:{...input.branchPolicy,heads:repos.map(r=>[original,original])}}])assert.ok(!eligible(fields));
  assert.ok(!eligible({},{quality:{items:[{status:'OPEN'}]}}));
  assert.ok(!eligible({},{outcome:'blocked'}));
  assert.ok(!eligible({},{},{outcome:'failed'}));
  assert.ok(!eligible({},{},{summary:'待你处理：请确认范围'}));
  assert.ok(!canRecheck({...scope,repos:[repos[0],{...repos[1],preexisting:false}]},report,{outcome:'done'}));
});
