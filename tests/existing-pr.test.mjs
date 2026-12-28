import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {execFileSync} from 'node:child_process';
import {gitCommand} from '../steer-engine-management/github-account.mjs';
import {pathToFileURL} from 'node:url';
import {mkdtempSync,mkdirSync,realpathSync,readFileSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// 仅测试模块替换进程和 GitHub 适配器。默认完全模拟，末项只允许临时目录内的 Git 文件传输。
const fake='data:text/javascript,'+encodeURIComponent(`
  let run;
  export const install=handler=>{run=handler;};
  export const gitCommand=(args,{method})=>({program:'git',args,env:{auth:method}});
  export const gh=(args,options)=>run('gh',args,options);
  export const execFile=()=>{throw Error('测试中禁止启动进程')};
  execFile[Symbol.for('nodejs.util.promisify.custom')]=(...args)=>run(...args);
`);
const {install}=await import(fake);
const unit=new URL('../steer-engine-management/lab/existing-pr.mjs?offline',import.meta.url).href;
const hook=registerHooks({resolve(name,context,next){
  if(context.parentURL===unit&&['../github-account.mjs','node:child_process'].includes(name))
    return {url:fake,shortCircuit:true};
  return next(name,context);
}});
const {deliverPullRequest,stageCandidate}=await import(unit).finally(()=>hook.deregister());

const repository='demo/ios-client',branch='develop',base='a'.repeat(40),head='b'.repeat(40),other='c'.repeat(40);
const taskId='d4e05141-e3be-4ff0-b5fa-a608c8997f3a',source='steer/task-'+taskId+'-'+head.slice(0,12);
const url='https://github.com/'+repository+'/pull/24',remote='https://github.com/'+repository+'.git';
const targetRef='refs/heads/'+branch,sourceRef='refs/heads/'+source,pulls='repos/'+repository+'/pulls';
const approval=()=>({number:24,state:'open',merged:false,merged_at:null,html_url:url,
  base:{repo:{full_name:repository},ref:branch,sha:base},
  head:{repo:{full_name:repository},ref:source,sha:head}});
const receipt={url,number:24,head,branch:source};
function fixture(t){
  const gitDir=realpathSync.native(mkdtempSync(join(tmpdir(),'steer-pr-test-')));
  mkdirSync(join(gitDir,'objects'));
  writeFileSync(join(gitDir,'steer-source.json'),JSON.stringify({repository,branch,base}));
  t.after(()=>rmSync(gitDir,{recursive:true,force:true}));
  const state={calls:[],base,parents:base,rows:[],pushes:0,posts:0,reads:0,lookups:0};
  const controller=new AbortController();
  const params={repository,branch,base,head,gitDir,taskId,signal:controller.signal};
  const deliver=override=>deliverPullRequest({...params,...override});
  const stage=override=>stageCandidate({...params,...override});
  const failed=()=>{throw Error('sensitive-cli-text ghp_fixture');};
  install(async(program,args,opts)=>{
    state.calls.push([program,...args]);
    assert.equal(opts.signal,controller.signal);
    if(program==='git'){
      state.auth=opts.env.auth;
      assert.notEqual(opts.cwd,gitDir);
      state.scratch=opts.cwd;
      if(args[0]==='init')return {stdout:''};
      assert.equal(opts.env.GIT_OBJECT_DIRECTORY,join(gitDir,'objects'));
      assert.equal(readFileSync(join(opts.cwd,'shallow'),'utf8'),base+'\n');
      if(args[0]==='show'){
        assert.equal(args.at(-2),head);
        return {stdout:head+' '+state.parents+'\n'};
      }
      if(args[0]==='ls-remote'){
        assert.deepEqual(args,['ls-remote','--refs',remote,targetRef,sourceRef]);
        state.lookups++;
        if(state.failGit)failed();
        return {stdout:state.base+'\t'+targetRef+'\n'+(state.tip?state.tip+'\t'+sourceRef+'\n':'')};
      }
      assert.deepEqual(args,['push','--no-follow-tags','--recurse-submodules=no',remote,head+':'+sourceRef]);
      state.pushes++;
      if(!state.dropped)state.tip=head;
      if(state.changedAfterPush)state.base=other;
      if(state.pushTimeout)failed();
      return {stdout:''};
    }
    assert.equal(program,'gh');
    assert.deepEqual(args.slice(0,4),['api','--hostname','github.com','--method']);
    const [method,path]=args.slice(4);
    if(method==='GET'&&path===pulls){
      assert.ok(args.includes('head=demo:'+source)&&args.includes('state=all'));
      if(state.cancel)controller.abort(Error('sensitive-cli-text'));
      if(state.failApi)failed();
      return {stdout:JSON.stringify(state.rows)};
    }
    if(method==='POST'){
      assert.equal(path,pulls);
      assert.ok(args.includes('head='+source)&&args.includes('base='+branch));
      state.posts++;
      if(!state.invisible)state.rows=[approval()];
      if(state.postTimeout)failed();
      return {stdout:JSON.stringify(state.created??approval())};
    }
    assert.equal(method,'GET');
    assert.equal(path,pulls+'/24');
    state.reads++;
    if(state.changedAfterRead)state.tip=other;
    return {stdout:JSON.stringify(state.detail??approval())};
  });
  return {state,deliver,stage,controller};
}

test('仅推送同一任务的版本分支，逐次回读申请与两个远端分支，重复提交不重写',async t=>{
  const {state:s,deliver}=fixture(t);
  assert.deepEqual(await deliver(),receipt);
  assert.equal(existsSync(s.scratch),false);
  assert.deepEqual(await deliver(),receipt);
  assert.deepEqual([s.pushes,s.posts,s.reads],[1,1,2]);
});

test('拒绝线上基准、不合法引用、跨仓 URL 和非完整对象号，不启动进程',async t=>{
  const {state:s,deliver}=fixture(t);
  for(const v of ['main','master','MAIN','-x','refs/heads/main','a..b','a//b','.bad','a/.bad','a.lock','dev:main','refs@{2}','x\n','HEAD',source])
    await assert.rejects(deliver({branch:v}),/开发分支/);
  for(const v of ['x//y','x--x/y','https://github.com/x/y','x/name.git','x/../y','foo/bar?go','x/extra/y','-x/y','user@x/y'])
    await assert.rejects(deliver({repository:v}),/开发分支/);
  for(const override of [{base:head},{head:head.toUpperCase()},{head:head.slice(1)},{taskId:'bad'},{head:'0'.repeat(40)}])
    await assert.rejects(deliver(override),/开发分支/);
  await assert.rejects(deliver({gitDir:'relative'}),/目录/);
  for(const override of [{repository:'demo/another'},{branch:'feature/one'},{base:other}])
    await assert.rejects(deliver(override),/检出来源/);
  assert.equal(s.calls.length,0);
});

test('拒绝多父提交、错父提交、基准移动与任务分支冲突',async t=>{
  const {state:s,deliver}=fixture(t);
  for(const parents of [other,base+' '+other,'']){
    s.parents=parents;
    await assert.rejects(deliver(),/直接子提交/);
  }
  s.parents=base;s.base=other;
  await assert.rejects(deliver(),/基准已变化/);
  s.base=base;s.tip=other;
  await assert.rejects(deliver(),/任务分支已变化/);
  assert.deepEqual([s.pushes,s.posts],[0,0]);
  s.tip=null;s.changedAfterPush=true;
  await assert.rejects(deliver(),/基准已变化/);
  assert.deepEqual([s.pushes,s.posts],[1,0]);
});

test('推送或申请超时时只读回，远端尚未同步也不会重复建单',async t=>{
  const {state:s,deliver}=fixture(t);
  s.pushTimeout=true;s.postTimeout=true;s.invisible=true;
  await assert.rejects(deliver(),/尚未核实/);
  await assert.rejects(deliver(),/已提交过申请/);
  s.rows=[approval()];
  assert.deepEqual(await deliver(),receipt);
  assert.deepEqual([s.pushes,s.posts],[1,1]);
});
test('两次超时都已落地可当场回读，回读失败不返回成功',async t=>{
  const {state:s,deliver}=fixture(t);
  s.pushTimeout=true;s.postTimeout=true;
  assert.deepEqual(await deliver(),receipt);
  s.detail=approval();s.detail.head.sha=other;
  await assert.rejects(deliver(),/不符/);
  s.detail=approval();s.changedAfterRead=true;
  await assert.rejects(deliver(),/任务分支已变化/);
  assert.deepEqual([s.pushes,s.posts],[1,1]);
});
test('即使任务分支被删，已关闭、重复、改投或伪造的申请也不能另建',async t=>{
  const {state:s,deliver}=fixture(t);
  s.rows=[approval(),approval()];
  await assert.rejects(deliver(),/不唯一/);
  for(const modify of [
    p=>p.state='closed',p=>p.merged=true,p=>p.head.repo.full_name='fork/ios-client',p=>p.base.ref='main',
    p=>p.base.sha=other,p=>p.html_url=url+'?next',p=>p.head.ref='test',p=>p.number='24'
  ]){
    const p=approval();modify(p);s.rows=[p];
    await assert.rejects(deliver(),/不符/);
  }
  s.rows=[approval()];
  await assert.rejects(deliver(),/已不存在/);
  assert.deepEqual([s.pushes,s.posts],[0,0]);
});

test('工具错误和取消不回显凭据，不在取消后推送',async t=>{
  const {state:s,deliver}=fixture(t);
  s.failGit=true;await assert.rejects(deliver(),/^Error: 无法核对 Git ls-remote 结果，请检查版本、网络和仓库权限$/);
  s.failGit=false;s.failApi=true;
  await assert.rejects(deliver(),/^Error: 无法核对 GitHub 合并申请，请检查网络与访问权限$/);
  s.failApi=false;s.cancel=true;
  await assert.rejects(deliver(),/^Error: 交付已中止，请核对远端状态$/);
  await assert.rejects(deliver(),/已中止/);
  assert.deepEqual([s.pushes,s.posts],[0,0]);
});

test('Git Credential Manager 只推候选分支，另一台已取回相同版本的节点可核实后单独建申请',async t=>{
  const win=fixture(t);
  await assert.rejects(win.stage({method:'ssh'}),/登录方式/);
  assert.equal(win.state.calls.length,0);
  for(let i=0;i<2;i++)
    assert.deepEqual(await win.stage({method:'manager'}),{head,branch:source});
  assert.equal(win.state.auth,'manager');
  assert.equal(win.state.pushes,1);
  assert.equal(win.state.calls.every(([program])=>program==='git'),true);
  const mac=fixture(t);
  mac.state.tip=win.state.tip;
  assert.deepEqual(await mac.deliver(),receipt);
  assert.equal(mac.state.auth,'gh');
  assert.deepEqual([mac.state.pushes,mac.state.posts,mac.state.reads],[0,1,1]);
});
test('仅推分支也必须复核基准和远端推送结果',async t=>{
  const {state:s,stage}=fixture(t);
  s.dropped=true;
  await assert.rejects(stage(),/未确认推送/);
  s.dropped=false;s.changedAfterPush=true;
  await assert.rejects(stage(),/基准已变化/);
  assert.equal(s.posts,0);
  assert.equal(s.auth,'gh');
});

test('临时文件仓验证浅检出的真实 Git 参数，候选仅出现在指定任务分支',async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'steer-pr-local-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const origin=join(root,'origin.git'),gitDir=join(root,'source.git');
  mkdirSync(origin);mkdirSync(gitDir);
  const git=(cwd,args,extra={})=>{
    const command=gitCommand(['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{localSource:true});
    return execFileSync(command.program,command.args,{cwd,env:{...command.env,...extra,GIT_ALLOW_PROTOCOL:'file'},
      windowsHide:true,input:'',encoding:'utf8',stdio:'pipe'}).trim();
  };
  for(const dir of [origin,gitDir])git(dir,['init','--bare','--template=','--object-format=sha1']);
  const tree=git(origin,['mktree']);
  const ancestor=git(origin,['commit-tree',tree,'-m','previous']);
  const base=git(origin,['commit-tree',tree,'-p',ancestor,'-m','base']);
  git(origin,['update-ref',targetRef,base]);
  const file=pathToFileURL(origin).href;
  git(gitDir,['fetch','--depth=1',file,targetRef]);
  const head=git(gitDir,['commit-tree',tree,'-p',base,'-m','candidate']);
  writeFileSync(join(gitDir,'steer-source.json'),JSON.stringify({repository,branch,base}));
  install(async(program,args,opts)=>{
    assert.equal(program,'git');
    const copy=args.map(a=>a===remote?file:a);
    return {stdout:git(opts.cwd,copy,opts.env)};
  });
  const params={repository,branch,base,head,gitDir,taskId,method:'manager'};
  const name='steer/task-'+taskId+'-'+head.slice(0,12);
  assert.deepEqual(await stageCandidate(params),{branch:name,head});
  assert.deepEqual(await stageCandidate(params),{branch:name,head});
  assert.equal(git(origin,['for-each-ref','--format=%(refname) %(objectname)']),targetRef+' '+base+'\nrefs/heads/'+name+' '+head);
});
