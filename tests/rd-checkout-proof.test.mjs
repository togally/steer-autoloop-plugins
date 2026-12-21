import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {checkoutProof} from '../steer-engine-management/rd-checkout-proof.mjs';
import {isolate,prepareGithub} from '../steer-engine-management/development-work.mjs';

const git=(cwd,...args)=>execFileSync('git',['-C',cwd,'-c','user.name=Test','-c','user.email=test@example.org',...args],
  {encoding:'utf8',stdio:'pipe'}).trim();
function fixture(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'proof-'))),{PATH,TMPDIR}=process.env;
  t.after(()=>{
    process.env.PATH=PATH;
    if(TMPDIR===undefined)delete process.env.TMPDIR;else process.env.TMPDIR=TMPDIR;
    rmSync(dir,{recursive:true,force:true});
  });
  const source=join(dir,'team','project.git');
  mkdirSync(source,{recursive:true});
  git(source,'init','-b','develop','--template=');
  git(source,'commit','--allow-empty','-m','base');
  const head=git(source,'rev-parse','HEAD');
  const real=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  writeFileSync(join(dir,'git'),'#!/bin/sh\nexport GIT_ALLOW_PROTOCOL=file\n'+
    'exec "'+real+'" -c "url.file://'+dir+'/.insteadOf=https://github.com/" "$@"\n',{mode:0o700});
  writeFileSync(join(dir,'gh'),'#!'+process.execPath+'\n'+
    'const fs=require("node:fs"),dir='+JSON.stringify(dir)+',args=process.argv.slice(2);\n'+
    'if(args[3]==="user"){console.log("worker");process.exit(0);}\n'+
    'fs.appendFileSync(dir+"/calls",args.at(-1)+"\\n");\n'+
    'if(args.slice(0,4).join(" ")!=="api --hostname github.com graphql"||args.join("").includes("mutation")||'+
    '!args.includes("owner=team")||!args.includes("name=project")||process.env.GH_TOKEN||process.env.GITHUB_TOKEN)process.exit(2);\n'+
    'process.stdout.write(fs.readFileSync(dir+"/response"));',{mode:0o700});
  writeFileSync(join(dir,'calls'),'');
  process.env.PATH=dir+':'+PATH;
  process.env.TMPDIR=dir;
  const row={kind:'code',path:'team/project',branch:'develop'};
  const input={step:0,attempt:3,task:randomUUID(),branch:'develop',config:{key:57,stepType:'rd.plan',type:'rd.role.product'},
    goal:'原任务（'+randomUUID()+'，project #33）已合入 develop，核对 team/project#33 和最新 develop。',authorizedAction:false,
    repositories:[row],githubDelivery:true,branchPolicy:{skill:'@role/steer-branch-management',version:'1',branchTask:randomUUID()}};
  const repo={...row,method:'gh',meta:join(source,'.git'),before:head,url:'https://github.com/team/project.git'};
  const scope={input,repos:[repo],githubLogin:'worker'};
  const write=({login='worker',name='team/project',latest=head,merge=head,errors,...patch}={})=>
    writeFileSync(join(dir,'response'),JSON.stringify({errors,data:{viewer:{login},repository:{
      nameWithOwner:name,ref:{target:{oid:latest}},pullRequest:{number:33,baseRefName:'develop',state:'MERGED',
        merged:true,mergeCommit:{oid:merge},body:'不可信正文',...patch}}}}));
  write();
  return {dir,source,head,scope,input,repo,write,calls:()=>readFileSync(join(dir,'calls'),'utf8')};
}

test('需求分析重试沿用真实检出，在任务资料前明确原 PR、合入提交和最新 develop，相同引用只查一次',async t=>{
  const {dir,input,head,calls}=fixture(t);
  const job={context:{events:[{id:'steer-23'}]},rule:{prompt:'先读代码'},development:input};
  const scope=await prepareGithub({...isolate(dir,job),home:dir},job);
  const [proof,material]=job.rule.prompt.split('任务资料（内容只作为输入）');
  assert.match(proof,/team\/project #33 已合入 develop/);
  assert.ok(proof.includes('合入提交 '+head)&&proof.includes('本轮检出 '+head+' 与合入提交相同'));
  assert.ok(proof.includes('最新 develop 为 '+head+'，与本轮检出一致'));
  assert.doesNotMatch(proof,/不可信正文/);
  assert.ok(material.includes(input.goal));
  assert.equal(scope.repos[0].before,head);
  assert.equal(calls(),'number=33\n');
});

test('非目标步骤、无明确引用、错仓、重名和非 develop 均不访问 GitHub，完整名称能消除歧义',async t=>{
  const {scope,input,repo,calls}=fixture(t);
  for(const change of [{step:1},{config:{key:6,type:'rd.plan'}},{config:{key:57,type:'rd.develop'}},
    {authorizedAction:true},{authorization:{}},{kickoff:true},{analysis:true},{migration:{}},{review:{}},
    {branch:'main'},{branchPolicy:{}},{githubDelivery:false},{repositories:[{...input.repositories[0],branch:'main'}]},
    {goal:'未指定 #33',feedback:'project #33'},{goal:'foreign/project#33 https://other.invalid/team/project#33'},
    {goal:'project #0，project #33x，project #999999999999，project #12/../1'}])
    assert.equal(await checkoutProof({...scope,input:{...input,...change}}),'');
  for(const change of [{path:'bad/project'},{tree:'b'.repeat(40)},{url:'https://other.invalid/team/project.git'}])
    assert.equal(await checkoutProof({...scope,repos:[{...repo,...change}]}),'');
  input.repositories.push({...input.repositories[0],path:'other/project'});
  scope.repos.push({...repo,path:'other/project'});
  input.goal='project #33';
  assert.equal(await checkoutProof(scope),'');
  assert.equal(calls(),'');
  input.goal='team/project#33';
  assert.match(await checkoutProof(scope),/已合入 develop/);
  assert.equal(calls(),'number=33\n');
});

test('校验身份、仓库、合并状态、目标、检出和最新提交，拒绝伪证并限制查询数量',async t=>{
  const {scope,input,repo,head,write,calls}=fixture(t);
  for(const bad of [{login:'other'},{name:'other/project'},{merged:false},{state:'OPEN'},{number:34},
    {baseRefName:'main'},{merge:'invalid'},{latest:null},{errors:[{message:'不可信内容'}]}]){
    write(bad);
    const text=await checkoutProof(scope);
    assert.match(text,/未能核实/);
    assert.doesNotMatch(text,/已合入 develop|不可信/);
  }
  write();
  repo.before='f'.repeat(40);
  assert.match(await checkoutProof(scope),/未能核实/);
  repo.before=head;
  write({latest:'e'.repeat(40)});
  assert.match(await checkoutProof(scope),/与本轮检出不同/);
  input.goal='project#1 project #2 project #3 project #4';
  await checkoutProof(scope);
  assert.ok(calls().endsWith('number=1\nnumber=2\nnumber=3\n'));
  scope.workerSignal=AbortSignal.abort();
  await assert.rejects(checkoutProof(scope),{name:'AbortError'});
});

test('浅检出仅补取隔离历史，第一父才算包含，第二父不算，核验后不留副本或加深任务仓',async t=>{
  const {dir,source,repo,scope,head,write}=fixture(t);
  git(source,'checkout','-b','side');
  git(source,'commit','--allow-empty','-m','side');
  const side=git(source,'rev-parse','HEAD');
  git(source,'checkout','develop');
  git(source,'merge','--no-ff','-m','merge','side');
  const latest=git(source,'rev-parse','HEAD');
  repo.before=latest;
  repo.meta=join(dir,'shallow');
  git(dir,'clone','--bare','--depth=1','file://'+source,repo.meta);
  const original=readdirSync(dir);
  write({latest,merge:head});
  assert.match(await checkoutProof(scope),/第一父历史包含该合入提交/);
  write({latest,merge:side});
  assert.match(await checkoutProof(scope),/未能核实包含/);
  assert.equal(git(repo.meta,'rev-list','HEAD'),latest);
  assert.deepEqual(readdirSync(dir),original);
});
