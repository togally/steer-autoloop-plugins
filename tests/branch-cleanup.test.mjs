import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,realpathSync,existsSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {confirmed} from '../steer-engine-management/branch-rounds.mjs';
import {cleanupHandler} from '../steer-engine-management/branch-cleanup.mjs';
import {isolate,prepareGithub,deliver} from '../steer-engine-management/development-work.mjs';

async function fixture(t,readOnly=false){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'cleanup-')));
  const path=process.env.PATH, real=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  t.after(()=>{process.env.PATH=path;rmSync(root,{recursive:true,force:true});});
  const git=(cwd,...args)=>execFileSync(real,['-C',cwd,'-c','user.name=Test','-c','user.email=test@example.org',
    ...args],{encoding:'utf8',stdio:'pipe'}).trim();
  const task=randomUUID(),name='steer/'+task+'/code';
  const repo='example/work',remote=join(root,repo+'.git');
  const seed=mkdtempSync(join(root,'seed-'));
  git(seed,'init','-b','develop');
  writeFileSync(join(seed,'file.txt'),'base');
  git(seed,'add','.');git(seed,'commit','-m','base');
  const before=git(seed,'rev-parse','HEAD');
  mkdirSync(dirname(remote));
  git(seed,'clone','--bare',seed,remote);
  // 只连接临时裸仓库。模拟 GitHub 只读接口和检查后、推送前发生的真实并发提交。
  writeFileSync(join(root,'git'),`#!/bin/sh
export GIT_ALLOW_PROTOCOL=file
case "$*" in
  *"push "*" :refs/heads/"*) if [ -e "${root}/race" ]; then
    env -u GIT_WORK_TREE GIT_DIR="${remote}" "${real}" update-ref refs/heads/${name} "${before}" || exit 1
  fi;;
esac
exec "${real}" -c "url.file://${root}/.insteadOf=https://github.com/" "$@"
`,{mode:0o700});
  writeFileSync(join(root,'gh'),`#!/usr/bin/env node
const fs=require('fs'), args=process.argv.slice(2), target=args[3];
if(target==='user'){console.log('tester');process.exit(0);}
const info=JSON.parse(fs.readFileSync('${root}/status.json'));
const name='${name}',repo='${repo}',sha=info.sha;
if(target==='repos/'+repo)console.log(JSON.stringify({name:repo,default:'develop',archived:false}));
else if(target.endsWith('/pulls')){
  if(args.includes('state=open'))console.log(info.busy?1:0);
  else if(args.includes('base=develop')&&args.includes('head=example:'+name)){
    console.log(JSON.stringify(info.missing?[]:[{merged_at:'2026-01-01',source:info.fork?'other/work':repo,
      target:repo,head:name,base:'develop',sha}]));
  }else process.exit(2);
}else if(target.includes('/branches/'))console.log(JSON.stringify({name,sha,protected:!!info.protected}));
else if(target.includes('/compare/'))console.log(JSON.stringify({ancestor:sha,behind:info.behind||0}));
else process.exit(3);
`,{mode:0o700});
  process.env.PATH=root+':'+path;
  const base=join(root,'worker');
  mkdirSync(base);
  const repositories=[{kind:'code',path:repo,branch:'develop'}];
  const job={rule:{},context:{events:[{id:'steer-121'}]},development:{task,step:0,attempt:1,
    config:{type:'rd.develop'},githubDelivery:true,repositories,
    branchPolicy:{skill:'@role/steer-branch-management',version:'1.0.0',cleanupVersion:1}}};
  const scope=await prepareGithub({...isolate(base,job),home:root,draftWorker:readOnly},job);
  const file=readOnly?'review.txt':'code/'+repo+'/file.txt';
  writeFileSync(join(scope.cwd,file),'ready');
  const files=[{name:file,sha256:createHash('sha256').update('ready').digest('hex')}];
  writeFileSync(join(scope.cwd,scope.name),JSON.stringify({files,event:scope.event,task,...(readOnly&&{outcome:'completed'}),evidence:'测试任务已经核对归档'}));
  const proof=await deliver(scope,'完成',async()=>{});
  const sha=JSON.parse(proof.output).github[0][1];
  git(remote,'update-ref','refs/heads/develop',sha);
  const status=extra=>writeFileSync(join(root,'status.json'),JSON.stringify({sha,...extra}));
  status({});
  const command=(op='CHECK')=>{
    const id=randomUUID();
    return {type:'BRANCH_CLEANUP',schemaVersion:1,tenant:'steer',operationId:id,requestId:id,traceId:id,
      engineId:'1',engineEpoch:'epoch',createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString(),
      payload:{op,version:1,skill:'@role/steer-branch-management',task,workerKey:'worker',finished:true,
        event:'121',login:'tester',heads:[sha],approved:[op==='DELETE'],repositories,rounds:[['121',proof.hash]]}};
  };
  const handler=cleanupHandler(root,{engineId:'1',workerKey:'worker'},()=>false);
  const tip=()=>git(remote,'for-each-ref','--format=%(objectname)','refs/heads/'+name);
  return {root,name,repo,command,handler,status,scope,tip,git,remote,sha,before,proof};
}

test('只读核对、授权删除、回执重放不能删除重建的分支，保留归档',async t=>{
  const {command,handler,scope,git,remote,sha,tip,name}=await fixture(t);
  assert.deepEqual((await handler(command())).results,['READY']);
  assert.equal(tip(),sha);
  const approved=command('DELETE');
  const result=await handler(approved);
  assert.deepEqual(result.results,['DELETED']);
  assert.equal(result.local,'CLEANED');
  assert.equal(tip(),'');
  assert.equal(git(remote,'rev-parse','develop'),sha);
  assert.equal(existsSync(scope.cwd),false);
  assert.equal(existsSync(join(scope.doc,'121','code/example/work/file.txt')),true);
  git(remote,'update-ref','refs/heads/'+name,sha);
  assert.deepEqual(await handler(approved),result);
  assert.equal(tip(),sha);
});

test('未完成、无授权、无合并证据、不同来源、仍占用和保护分支均保留',async t=>{
  const {command,handler,status,tip,sha,git,remote,before}=await fixture(t);
  for(const change of [{finished:false},{approved:[false]},{task:'../bad'},{workerKey:'other'}]){
    const bad=command('DELETE');
    Object.assign(bad.payload,change);
    assert.equal(await handler(bad),undefined);
  }
  for(const [extra,expected] of [[{missing:true},'PENDING'],[{fork:true},'PENDING'],[{busy:true},'BUSY'],
      [{protected:true},'PROTECTED']]){
    status(extra);
    assert.deepEqual((await handler(command('DELETE'))).results,[expected]);
  }
  git(remote,'update-ref','refs/heads/develop',before);
  status({behind:1});
  assert.deepEqual((await handler(command('DELETE'))).results,['UNMERGED']);
  assert.equal(tip(),sha);
});

test('检查后分支被改动时，远端提交租约拒绝删除',async t=>{
  const {command,handler,root,tip,before,scope}=await fixture(t);
  writeFileSync(join(root,'race'),'race');
  assert.deepEqual((await handler(command('DELETE'))).results,['ERROR']);
  assert.equal(tip(),before);
  assert.ok(existsSync(scope.cwd));
  assert.deepEqual((await handler(command('DELETE'))).results,['MOVED']);
});

test('本地有新增文件时独立保留工作区，已授权且已合并的远端可清理',async t=>{
  const {command,handler,scope,tip}=await fixture(t);
  const draft=join(scope.cwd,'my-notes.txt');
  writeFileSync(draft,'keep');
  const result=await handler(command('DELETE'));
  assert.deepEqual(result.results,['DELETED']);
  assert.equal(tip(),'');
  assert.equal(result.local,'KEPT');
  assert.equal(readFileSync(draft,'utf8'),'keep');
});

test('无修改的真实检出经远程回读和 Worker 回执后释放 Git 副本，保留归档与源码',async t=>{
  const {scope,proof,remote,sha,git}=await fixture(t,true);
  const repo=scope.repos[0];
  assert.ok(existsSync(repo.meta));
  await confirmed(scope,{payload:{outcome:'done'},proof},{status:200,storedProof:proof.hash});
  assert.equal(existsSync(repo.meta),false);
  assert.equal(readFileSync(join(repo.dir,'file.txt'),'utf8'),'base');
  assert.equal(readFileSync(join(scope.doc,scope.event,'review.txt'),'utf8'),'ready');
  assert.equal(git(remote,'rev-parse','develop'),sha);
});
