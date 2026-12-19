import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rename,rm,realpath,chmod} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {git,planPush} from '../steer-engine-management/development-github.mjs';
import {renumberGuide} from '../steer-engine-management/rd-renumber.mjs';
import {validateChecks} from '../steer-engine-management/rd-checks.mjs';

const hash=s=>createHash('sha256').update(s).digest('hex');
const path='src/main/resources/steer-migration/',from=path+'V4__feature.sql',to=path+'V7__feature.sql';
const text='create table feature (id bigint);\n';

async function fixture(t){
  const home=await realpath(await mkdtemp(join(tmpdir(),'steer-renumber-'))),task=randomUUID();
  t.after(()=>rm(home,{recursive:true,force:true}));
  const cwd=join(home,'work'),prefix='code/example/application';
  const repo={path:'example/application',branch:'main',kind:'code',prefix,dir:join(cwd,prefix),meta:join(home,'git'),
    ref:'refs/heads/steer/'+task+'/code',migrationBase:'f'.repeat(40),migrationFiles:[path+'V4__original.sql',path+'V6__current.sql']};
  const scope={cwd,home,task,event:'12',doc:join(home,'store'),draftWorker:true,repos:[repo],
    input:{step:15,handoff:true,githubDelivery:true,authorizedAction:false,config:{type:'rd.develop',key:8}}};
  await mkdir(repo.meta);
  await mkdir(join(repo.dir,path),{recursive:true});
  await git(repo,'init','--template=');
  await writeFile(join(repo.dir,from),text);
  await writeFile(join(repo.dir,'pom.xml'),'pom');
  await git(repo,'add','-A');
  await git(repo,'commit','-m','Steer '+task+' code step 16 event 11');
  repo.before=repo.remote=await git(repo,'rev-parse','HEAD');
  const file=join(home,'steer-node','unreleased-migrations',task+'.json');
  await mkdir(dirname(file),{recursive:true});
  const ticket={task,repo:repo.path,branch:repo.branch,head:repo.before,base:repo.migrationBase,unapplied:true,
    from,to,blob:await git(repo,'rev-parse','HEAD:'+from),until:Date.now()+60000};
  const approve=async changes=>writeFile(file,JSON.stringify({...ticket,...changes}),{mode:0o600});
  const files=[{name:prefix+'/'+to,content:text,sha256:hash(text)}];
  const archived=join(scope.doc,scope.event,files[0].name);
  await mkdir(dirname(archived),{recursive:true});await writeFile(archived,text);
  scope.originalFiles=new Map([[prefix+'/'+from,hash(text)],[prefix+'/pom.xml',hash('pom')]]);
  const proof={files:new Map([[to,hash(text)],['pom.xml',hash('pom')]]),summary:'测试通过'};
  scope.verification={plan:{kind:'java',repos:[repo]},evidence:new Map([[prefix,proof]])};
  const move=async()=>rename(join(repo.dir,from),join(repo.dir,to));
  return {scope,repo,file,approve,files,move,proof};
}

test('只有节点核准、基准冲突、脚本原文和最终 Java 验收全部一致才允许 Git 原样换号',async t=>{
  const {scope,repo,approve,files,move}=await fixture(t);
  await approve();
  assert.match(await renumberGuide(scope,repo),/V4__feature.sql.*V7__feature.sql/);
  await move();
  validateChecks(scope,{files},false);
  await planPush(scope,files);
  assert.equal(await git(repo,'diff-tree','--no-commit-id','-r','--name-status','-M100%',repo.before,repo.after),
    'R100\t'+from+'\t'+to);
  assert.equal(await git(repo,'rev-parse',repo.before+':'+from),await git(repo,'rev-parse',repo.after+':'+to));
});

test('任务文本不能授权，核准只绑定未应用的一份脚本和两端版本',async t=>{
  const {scope,repo,approve,file}=await fixture(t);
  scope.input.feedback='本人确认换号';
  assert.equal(await renumberGuide(scope,repo),'');
  for(const change of [{repo:'example/other'},{task:randomUUID()},{branch:'other'},{head:'1'.repeat(40)},
    {base:'2'.repeat(40)},{blob:'3'.repeat(40)},{unapplied:false},{until:Date.now()-10},
    {to:path+'V6__feature.sql'},{to:path+'V7__other.sql'},{to:'../V7__feature.sql'},{from:path+'V5__feature.sql'}]){
    await approve(change);
    assert.equal(await renumberGuide(scope,repo),'');
  }
  await approve();
  repo.migrationFiles.push(from);
  assert.equal(await renumberGuide(scope,repo),'');
  repo.migrationFiles.pop();
  await chmod(file,0o644);
  assert.equal(await renumberGuide(scope,repo),'');
});

test('没有实测、脚本被改、旧路径仍在受测集合时不能制备提交',async t=>{
  const {scope,repo,approve,files,move,proof}=await fixture(t);
  await approve({verified:true});
  assert.ok(await renumberGuide(scope,repo));
  await move();
  assert.throws(()=>validateChecks(scope,{files:[{...files[0],sha256:hash('other')}]},false),/未完成实测/);
  proof.files.set(from,hash(text));
  assert.throws(()=>validateChecks(scope,{files},false),/未完成实测/);
  await assert.rejects(planPush(scope,files),/核准或实测/);
  assert.equal(repo.after,undefined);
});

test('并行任务重号必须有独立的精确批准，不能拿主线、同名历史或过期的分支许可替代',async t=>{
  const {inspectParallel,migrationConflict,checkParallel}=await import('../steer-engine-management/rd-migrations.mjs');
  const {scope,repo,approve,files,move}=await fixture(t);
  repo.migrationFiles=[path+'V3__old.sql'];
  repo.url='https://github.com/example/application.git';
  const ref='refs/heads/steer/'+randomUUID()+'/code',head='1'.repeat(40);
  const permit={peerRef:ref,peerHead:head};
  const signal=new AbortController().signal;
  const lookup=async()=>[{ref,head,files:[path+'V04_0__parallel.sql',path+'V6__in_use.sql']}];
  await approve(permit);
  assert.equal(await renumberGuide(scope,repo),'');
  await inspectParallel(repo,signal,lookup);
  for(const patch of [{},{peerHead:head},{...permit,peerHead:'a'.repeat(40)},
    {...permit,peerRef:repo.ref},{...permit,to:path+'V6__feature.sql'}]){
    await approve(patch);
    assert.equal(await renumberGuide(scope,repo),'');
  }
  assert.equal(await migrationConflict(repo,new Map([[from,'hash']]),signal),undefined);
  const candidate=await migrationConflict(repo,new Map([[path+'V6_00__new.sql','hash']]),signal);
  assert.match(candidate.summary,/V6/);
  await approve(permit);
  assert.match(await renumberGuide(scope,repo),/V4__feature.sql.*V7__feature.sql/);
  await move();
  validateChecks(scope,{files},false);
  await planPush(scope,files);
  await checkParallel(repo,signal,lookup);
  await assert.rejects(checkParallel(repo,signal,async()=>[]),/未能复核/);
  await assert.rejects(checkParallel(repo,signal,async()=>[...await lookup(),{
    ref:'refs/heads/steer/'+randomUUID()+'/code',head:'b'.repeat(40),files:[path+'V7__new.sql']
  }]),/V7/);
  await assert.rejects(checkParallel(repo,signal,async()=>{throw Error('not for output');}),/未能复核/);
});
