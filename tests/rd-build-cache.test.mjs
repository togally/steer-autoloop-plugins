import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {gzipSync} from 'node:zlib';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {chmodSync,existsSync,linkSync,mkdirSync,mkdtempSync,realpathSync,rmSync,readFileSync,writeFileSync,symlinkSync,renameSync} from 'node:fs';
import {frontendKey,supplyFrontend} from '../steer-engine-management/rd-frontend.mjs';
import {captureInputs,sealRound,confirmed,reclaimRounds} from '../steer-engine-management/branch-rounds.mjs';

const write=(path,value)=>{
  mkdirSync(dirname(path),{recursive:true});
  writeFileSync(path,value,{mode:0o600});
};
const hash=data=>createHash('sha256').update(data).digest('hex');
async function setup(t,{swift=false,managed=true,files={},existing=false}={}){
  const home=mkdtempSync(join(realpathSync(tmpdir()),'round-cache-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const task=randomUUID(),baseDir=join(home,'rd'),round=join(baseDir,'.steer-tasks',task,'round-cache1');
  const cwd=join(round,'workspace'),meta=join(round,'git-abcdef'),build=join(cwd,'.steer-build');
  const prefix='code/test/app',dir=join(cwd,prefix),cache=join(home,'steer-node','frontend');
  write(join(dir,'package.json'),'{}');
  write(join(dir,'package-lock.json'),'{}');
  for(const [name,data] of Object.entries(files))write(join(dir,name),data);
  write(join(meta,'objects','original'),'snapshot');
  const repo={prefix,dir,meta,kind:'code',before:'a'.repeat(40)};
  const scope={home,task,cwd,baseDir,event:'123',draftWorker:managed,repos:[repo],name:'steer-result-1-1.json',
    input:{task,config:{key:swift?9:24},handoff:true,githubDelivery:true,branchPolicy:{cleanupVersion:1}}};
  const key=await frontendKey(dir),base=join(cache,key),web=join(build,'web');
  const node=Buffer.from('runtime'),gz=gzipSync(node);
  const deps=join(home,'pkg','node_modules');
  write(join(deps,'a','a.js'),'test');
  write(join(deps,'b','b.js'),'test');
  mkdirSync(join(deps,'.bin'));
  symlinkSync('../a/a.js',join(deps,'.bin','tool'));
  const tgz=execFileSync('tar',['-czf','-','node_modules'],{cwd:dirname(deps),env:{...process.env,COPYFILE_DISABLE:'1'}});
  write(base+'.node.gz',gz);
  write(base+'.tgz',tgz);
  write(base+'.sha256',hash(Buffer.concat([tgz,gz])));
  await supplyFrontend(scope,{rule:{prompt:''}});
  if(existing)write(join(web,'package.json'),'{}');
  await captureInputs(scope);
  if(!swift&&managed){
    write(join(build,'node'),node);
    write(join(web,'package.json'),'{}');
    for(const [name,data] of Object.entries(files))write(join(web,name),data);
    execFileSync('tar',['-xzf',base+'.tgz'],{cwd:web});
  }
  repo.after=repo.before;
  const proof={hash:hash('verified')};
  const accept=()=>confirmed(scope,{payload:{outcome:'done'},proof},{status:200,storedProof:proof.hash});
  const seal=()=>sealRound(scope,{outcome:'completed',files:[]},proof);
  return {home,scope,cwd,meta,build,dir,base,key,repo,web,seal,accept,proof};
}

test('回执确认后回收相同副本并重新封存，重放不碰后续文件',async t=>{
  const {scope,cwd,meta,dir,build,web,base,key,home,seal,accept,proof}=await setup(t);
  await seal();
  await confirmed(scope,{payload:{outcome:'done'},proof},{status:200,storedProof:null});
  await confirmed(scope,{payload:{outcome:'done'},proof},{status:200,storedProof:hash('other')});
  await confirmed(scope,{payload:{outcome:'failed'},proof},{status:200,storedProof:proof.hash});
  await confirmed(scope,{payload:{outcome:'done'},proof:{hash:hash('other')}});
  assert.ok(existsSync(meta)&&existsSync(join(build,'node'))&&existsSync(join(web,'package.json')));
  await accept();
  for(const path of [meta,join(build,'node'),join(web,'package.json'),join(web,'node_modules/a/a.js'),join(cwd,'.steer-node.gz'),
    join(cwd,'.steer-web-'+key+'.tgz')])assert.equal(existsSync(path),false,path);
  assert.ok(existsSync(base+'.tgz')&&existsSync(base+'.node.gz')&&existsSync(join(dir,'package.json')));
  const other=await setup(t);
  await other.seal();
  await other.accept();
  write(join(other.build,'node'),'runtime');
  write(join(other.web,'package.json'),'{}');
  await other.accept();
  assert.ok(existsSync(join(other.build,'node'))&&existsSync(join(other.web,'package.json')));
  assert.equal(await reclaimRounds(home,{task:scope.task,rounds:[[scope.event,proof.hash]]},()=>true),'CLEANED');
});

test('落盘确认只回收本项目检出时登记、现有原件与副本均未变化的前端文件',async t=>{
  const keep={'src/changed.vue':'old','src/missing.ts':'old','src/edit.js':'old','src/both.css':'old',
    'src/secrets.js':'value','src/client.ts':'const password = "example"','src/raw.js':'bad\0data','src/mode.js':'same',
    'src/evidence.js':'proof','src/page.test.ts':'test','dist/index.js':'compiled','.steer-before.html':'capture'};
  const ok={'src/pages/main.vue':'<template/>','src/app.ts':'export {}','src/style.css':'body{}','package-lock.json':'{}'};
  const {cwd,web,dir,seal,accept}=await setup(t,{files:{...keep,...ok}});
  write(join(dir,'src/changed.vue'),'edited');
  rmSync(join(dir,'src/missing.ts'));
  write(join(web,'src/edit.js'),'edited');
  chmodSync(join(web,'src/mode.js'),0o700);
  for(const root of [web,dir]){
    write(join(root,'src/both.css'),'both changed');
    write(join(root,'src/new.ts'),'created in round');
  }
  write(join(cwd,'code/test/other/src/app.ts'),'export {}');
  await seal();
  await accept();
  for(const [name,data] of Object.entries(ok)){
    assert.equal(existsSync(join(web,name)),false,name);
    assert.equal(readFileSync(join(dir,name),'utf8'),data,name);
  }
  for(const name of [...Object.keys(keep),'src/new.ts'])assert.ok(existsSync(join(web,name)),name);
  assert.equal(readFileSync(join(cwd,'code/test/other/src/app.ts'),'utf8'),'export {}');
});

test('已有目录不登记，预置依赖对应的代码库发生变化时停止回收',async t=>{
  const existing=await setup(t,{existing:true});
  assert.equal(existing.scope.cleanTemporary,undefined);
  assert.ok(existsSync(join(existing.web,'package.json')));
  const {scope,cwd,web,seal,accept}=await setup(t);
  write(join(cwd,'code/test/other/package.json'),'{}');
  scope.frontendCache.prefix='code/test/other';
  await seal();
  await accept();
  assert.ok(existsSync(join(web,'package.json')));
});

test('副本和原件路径都不能穿过链接，换掉整个目录后也不清理',async t=>{
  const files={'src/js/a.js':'a','src/view/b.js':'b','src/c.js':'c','src/d.ts':'d'};
  const {home,web,dir,seal,accept}=await setup(t,{files});
  for(const [root,folder] of [[web,'js'],[dir,'view']]){
    const path=join(root,'src',folder),external=join(home,folder);
    renameSync(path,external);
    symlinkSync(external,path);
  }
  linkSync(join(web,'src/c.js'),join(home,'hardlink'));
  rmSync(join(web,'src/d.ts'));
  symlinkSync(join(dir,'src/d.ts'),join(web,'src/d.ts'));
  await seal();
  await assert.rejects(accept); // 封存拒绝带链接的轮次。
  for(const root of [web,dir])for(const name of Object.keys(files))
    assert.equal(readFileSync(join(root,name),'utf8'),files[name],name);
  for(const key of ['dir','web']){
    const other=await setup(t);
    renameSync(other[key],join(other.home,'old'));
    write(join(other[key],'package.json'),'{}');
    await other.seal();
    await other.accept();
    for(const root of [other.dir,other.web])assert.equal(readFileSync(join(root,'package.json'),'utf8'),'{}');
  }
});

test('只回收相同副本，保留新 Git 对象、依赖变更、代码、证据与目录链接',async t=>{
  const {home,meta,build,web,seal,accept}=await setup(t);
  const copy=join(web,'node_modules/a/a.js'),changed=join(web,'node_modules/b/b.js');
  const external=join(home,'external');
  renameSync(dirname(copy),external);
  symlinkSync(external,dirname(copy));
  write(join(meta,'objects','new'),'new');
  write(changed,'edit');
  write(join(build,'node'),'different');
  write(join(web,'app.js'),'only copy');
  write(join(build,'history.txt'),'test');
  await seal();
  await accept();
  assert.equal(existsSync(join(web,'node_modules/.bin/tool')),false);
  for(const file of [copy,changed,join(meta,'objects/new'),join(build,'node'),join(web,'app.js'),join(build,'history.txt')])
    assert.ok(existsSync(file),file);
});

test('新提交、替换的构建根、未登记或受阻轮次都保留',async t=>{
  const {build,meta,repo,seal,accept}=await setup(t);
  repo.after='b'.repeat(40);
  renameSync(build,build+'.keep');
  write(join(build,'node'),'runtime');
  await seal();
  await accept();
  assert.ok(existsSync(meta)&&existsSync(join(build,'node')));
  for(const managed of [false,true]){
    const other=await setup(t,{managed});
    await sealRound(other.scope,{outcome:'blocked',files:[]},other.proof).catch(()=>{});
    await other.accept();
    assert.ok(existsSync(other.meta));
    if(managed)assert.ok(existsSync(join(other.build,'node')));
  }
});

test('只清理预留副本里的 Swift 编译缓存，保留源码、假缓存和仓库内模块',async t=>{
  const {dir,build,seal,accept}=await setup(t,{swift:true});
  const pcm=Buffer.from('CPCH'+'x'.repeat(60)),file='cache/AB12C/UI-A1BCD.pcm';
  write(join(build,file),pcm);
  write(join(dir,file),pcm);
  write(join(build,'cache/C-ABCDE.swiftmodule'),'text');
  write(join(build,'cache/source.swift'),'func foo(){}');
  await seal();
  await accept();
  assert.equal(existsSync(join(build,file)),false);
  assert.equal(readFileSync(join(build,'cache/C-ABCDE.swiftmodule'),'utf8'),'text');
  assert.ok(existsSync(join(dir,file))&&existsSync(join(build,'cache/source.swift')));
});

test('引擎仅在落盘和回读一致时确认，原生 200 与不一致的重放不确认',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {workerMqttHub}=await import('../steer-engine-management/worker-mqtt-hub.mjs');
  const {workerTopics,runtimeEnvelope}=await import('../steer-engine-management/worker-mqtt-transport.mjs');
  const {home}=await setup(t);
  const db=new DatabaseSync(':memory:'),stop=new AbortController(),settings={engineId:'17',engineEpoch:'epoch'};
  db.exec('CREATE TABLE keys(kind TEXT,name TEXT,hash TEXT)');
  db.prepare('INSERT INTO keys VALUES (?,?,?)').run('worker','worker',hash('key'));
  const token='A'.repeat(43),out={};
  const client={connected:true,publishAsync:async(_,raw)=>out.resolve(JSON.parse(raw))};
  const hub=workerMqttHub({home,native:{db},settings,client,signal:stop.signal,handle:async()=>Response.json({ok:true})});
  t.after(()=>{stop.abort();db.close();});
  const state=new DatabaseSync(join(home,'steer-node','worker-mqtt.db'));
  const identity=hash(JSON.stringify(['17','epoch','worker','42',token]));
  state.prepare('INSERT INTO worker_credentials VALUES (?,?,?,?)').run('17','epoch','worker',hash('key'));
  state.prepare('INSERT INTO worker_runs VALUES (?,?,?,?,?,?)').run('17','epoch','worker',42,hash(token),Date.now()+60000);
  state.prepare('INSERT INTO rd_transfer VALUES (?,?,?,?,?)').run(identity,'task','123','[]',Date.now()+60000);
  state.close();
  async function send(output){
    const summary='完成',payload={outcome:'done',summary};
    const {packet}=runtimeEnvelope('POST','/v1/runs/42/result',{token,payload});
    const proof={summary,event:'123',output,hash:hash(output)};
    return new Promise(resolve=>{
      out.resolve=resolve;
      hub.message(workerTopics('17','worker').up,Buffer.from(JSON.stringify({schemaVersion:1,...packet,proof})),{retain:false});
    });
  }
  const missing=await send('{}');
  assert.equal(missing.status,200);
  assert.equal(missing.storedProof,null);
  mkdirSync(join(home,'steer-node','development'));
  assert.equal((await send('{}')).storedProof,hash('{}'));
  assert.equal((await send('{}')).storedProof,hash('{}'));
  assert.equal((await send('{"another":true}')).storedProof,null);
});

test('旧引擎只核对已存在的重复依赖并照常封存，保留 Git 副本',async t=>{
  const {scope,meta,build,web,home,seal,proof}=await setup(t,{files:{'src/app.js':'x'}});
  await seal();
  await confirmed(scope,{payload:{outcome:'done'},proof},{status:200});
  assert.ok(existsSync(meta));
  assert.equal(existsSync(join(build,'node')),false);
  assert.ok(existsSync(join(web,'package.json'))&&existsSync(join(web,'src/app.js')));
  assert.equal(await reclaimRounds(home,{task:scope.task,rounds:[[scope.event,proof.hash]]},()=>true),'CLEANED');
});
