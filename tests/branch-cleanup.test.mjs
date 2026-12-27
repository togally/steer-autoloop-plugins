import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,realpathSync,existsSync,readFileSync,writeFileSync,rmSync,
  statSync,lstatSync,symlinkSync,linkSync,chmodSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {confirmed} from '../steer-engine-management/branch-rounds.mjs';
import {shareCheckout} from '../steer-engine-management/development-github.mjs';
import {cleanupHandler} from '../steer-engine-management/branch-cleanup.mjs';
import {isolate,prepareGithub,deliver} from '../steer-engine-management/development-work.mjs';

async function fixture(t,readOnly=false,asset){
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
  if(asset)writeFileSync(join(seed,'asset.png'),asset);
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
  const isolated=isolate(base,job);
  const previous=join(isolated.cwd,'round-old123','workspace','code',repo,'asset.png');
  if(asset){
    mkdirSync(dirname(previous),{recursive:true,mode:0o700});
    writeFileSync(previous,asset);
  }
  const scope=await prepareGithub({...isolated,home:root,draftWorker:readOnly},job);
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
  return {root,name,repo,command,handler,status,scope,tip,git,remote,sha,before,proof,previous};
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

test('Mac 新检出共享相同数据块，独立写入且不妨碍回执后回收 Git 副本',{skip:process.platform!=='darwin'},async t=>{
  const asset=Buffer.alloc(128*1024,42);
  const {scope,proof,previous,sha,tip}=await fixture(t,true,asset);
  const repo=scope.repos[0],current=join(repo.dir,'asset.png');
  assert.notEqual(statSync(current).ino,statSync(previous).ino);
  assert.equal(statSync(current).nlink,1);
  // 读取 APFS 的独占字节数与克隆标识，避免把两份内容相同的全量副本误当作共享。
  const stats=JSON.parse(execFileSync('/usr/bin/python3',['-I','-B','-c',`
import ctypes, json, os, struct, sys
def info(path):
    buf = ctypes.create_string_buffer(64)
    fields = struct.pack('=HHIIIII', 5, 0, 0x80000000, 0, 0, 0, 0x1108)
    assert ctypes.CDLL(None).getattrlist(os.fsencode(path), fields, buf, 64, 0x21) == 0
    size, *flags, private, clone, refs = struct.unpack('=6IQQI', buf.raw[:44])
    assert size == 44 and flags[-1] == 0x1108
    return [private, str(clone), refs]
print(json.dumps([info(p) for p in sys.argv[1:]]))
`,previous,current]));
  assert.equal(stats[1][0],0);
  assert.equal(stats[0][1],stats[1][1]);
  assert.ok(stats[1][2]>=2);
  await confirmed(scope,{payload:{outcome:'done'},proof},{status:200,storedProof:proof.hash});
  assert.equal(existsSync(repo.meta),false);
  assert.equal(tip(),sha);
  assert.deepEqual(readFileSync(current),asset);
  writeFileSync(current,'independent edit');
  assert.deepEqual(readFileSync(previous),asset);
});

test('检出共享跳过不同内容、权限、软硬链接及身份不匹配的目录',{skip:process.platform!=='darwin'},t=>{
  const base=realpathSync(mkdtempSync(join(tmpdir(),'share-')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const task=join(base,'.steer-tasks',randomUUID()),prefix='docs/org/app';
  const round=join(task,'round-new123'),current=join(round,'workspace',prefix);
  const old=join(task,'round-old123','workspace',prefix);
  const script=fileURLToPath(new URL('../steer-engine-management/rd-share-checkout.py',import.meta.url));
  const run=ino=>execFileSync('/usr/bin/python3',['-I','-B',script,round,String(ino),'.steer-clone-'+randomUUID(),prefix],{encoding:'utf8'});
  const bytes=Buffer.alloc(70000,12);
  for(const dir of [current,old]){
    mkdirSync(dir,{recursive:true,mode:0o700});
    for(const name of ['a','b','c','d','e','f','.env','valid'])writeFileSync(join(dir,name),bytes);
  }
  const valid=join(current,'valid'),before=lstatSync(valid,{bigint:true});
  assert.equal(run('0'),'');
  assert.equal(lstatSync(valid,{bigint:true}).ino,before.ino);
  writeFileSync(join(old,'a'),Buffer.alloc(bytes.length,13));
  chmodSync(join(old,'b'),0o755);
  linkSync(join(current,'c'),join(base,'mine'));
  linkSync(join(old,'d'),join(base,'theirs'));
  for(const [dir,name] of [[current,'e'],[old,'f']]){
    rmSync(join(dir,name));
    symlinkSync(valid,join(dir,name));
  }
  mkdirSync(join(current,'nested'));
  symlinkSync(current,join(old,'nested'));
  writeFileSync(join(current,'nested','valid'),bytes);
  const untouched=['a','b','c','d','e','f','.env','nested/valid'];
  const ids=()=>untouched.map(name=>lstatSync(join(current,name)).ino);
  const expected=ids();
  assert.equal(run(statSync(round).ino).trim(),prefix);
  assert.deepEqual(ids(),expected);
  assert.equal(lstatSync(valid,{bigint:true}).mtimeNs,before.mtimeNs);
  assert.deepEqual(readFileSync(join(current,'a')),bytes);
  assert.deepEqual(readdirSync(round),['workspace']);
});

test('共享工具缺失不刷新索引，中途退出仅清理自己的临时文件并刷新已处理的仓库',{skip:process.platform!=='darwin'},async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'share-exit-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const prefixes=['code/org/app','docs/org/docs'];
  const keep='.steer-clone-'+randomUUID();
  writeFileSync(join(root,keep),'unrelated');
  assert.equal((await shareCheckout(root,prefixes,async()=>{throw Error('ENOENT');})).size,0);
  const changed=await shareCheckout(root,prefixes,async(_,args)=>{
    writeFileSync(join(root,args[5]),'temporary');
    throw Object.assign(Error('timeout'),{stdout:prefixes[0]+'\nunknown\n'});
  });
  assert.deepEqual([...changed],[prefixes[0]]);
  assert.deepEqual(readdirSync(root),[keep]);
});
