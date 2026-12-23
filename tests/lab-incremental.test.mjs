import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {dir,manifest,store,hash} from '../steer-engine-management/lab/files.mjs';
import {projectHooks} from '../steer-engine-management/lab/project.mjs';

async function sample(t){
  const home=realpathSync.native(mkdtempSync(join(tmpdir(),'incremental-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const cfg={version:1,instructions:'维护原项目'},rules=['保持入口'];
  store(join(home,'project.json'),cfg);
  const task={id:randomUUID(),scope:'rehearsal',inputSeq:1,messages:[],proofs:[],catalog:{revision:'v1'},
    project:{parts:['notes','phone','api'],rules,revision:hash(JSON.stringify([cfg,'v1',rules])),
      instructions:'遵守项目约定',checklist:['新增后重开'],repositories:[
        {path:'notes',branch:'develop',kind:'docs',tool:'docs'},
        {path:'phone',branch:'develop',kind:'code',tool:'ios'},
        {path:'api',branch:'develop',kind:'code',tool:'java'}]}};
  const cwd=dir(join(home,'tasks',task.id,'work')),signal=new AbortController().signal;
  const put=(path,text)=>{const file=join(cwd,path);dir(dirname(file));writeFileSync(file,text);};
  const calls={ios:0,java:0,pair:0},state={environment:'toolchain-1',status:'pass'};
  const options={environment:()=>state.environment};
  for(const key of Object.keys(calls))options[key]=async({touch})=>{
    calls[key]++;
    state.onCheck?.();
    return {status:key==='pair'?state.status:'pass',summary:key+' checked',
      ...(touch?{touch:{status:'pass',digest:hash(JSON.stringify(touch.steps)),screens:state.screens}}:{})};
  };
  const hooks=projectHooks(home,options);
  task.project=await hooks.prepareProject({task,cwd,signal});
  put('notes/start.md','how to use');
  put('phone/App.swift','v1');
  put('phone/README.md','v1');
  put('phone/App.xcodeproj/project.pbxproj','standard project');
  put('api/spec.json','v1');
  const run=(extra={})=>hooks.verifyProject({task,cwd,signal,files:manifest(cwd),...extra});
  return {home,cwd,task,state,calls,put,run};
}

test('说明变动不重复实测，仍更新提交。接口、测试、资源、原型及工具变化必须重新验证',async t=>{
  const {task,calls,state,put,run}=await sample(t);
  const first=await run();
  assert.deepEqual(calls,{ios:1,java:1,pair:1});
  put('notes/start.md','updated guide');
  put('phone/README.md','updated');
  const second=await run();
  assert.equal(second.status,'pass');
  assert.match(second.summary,/复用本单/);
  assert.equal(second.reuse.length,3);
  assert.deepEqual(calls,{ios:1,java:1,pair:1});
  assert.deepEqual(second.commits.map((r,i)=>r.sha!==first.commits[i].sha),[true,true,false]);
  put('api/spec.json','v2');
  await run();
  assert.deepEqual(calls,{ios:1,java:2,pair:2});
  put('phone/tests/Integration.swift','v2');
  await run();
  assert.deepEqual(calls,{ios:2,java:2,pair:3});
  put('phone/App.xcodeproj/project.pbxproj','resource README.md');
  await run();
  put('phone/README.md','resource content changed');
  await run();
  assert.deepEqual(calls,{ios:4,java:2,pair:5});
  put('notes/prototype/main.js','v2');
  await run();
  state.environment='toolchain-2';
  await run();
  task.acceptance={text:'增加翻页'};
  await run();
  task.evidenceRevision=1;
  await run();
  task.inputSeq++;
  await run();
  assert.deepEqual(calls,{ios:9,java:7,pair:10});
});

test('交接、失败、工具不明、模拟器计划变化和强制复测不复用旧回执',async t=>{
  const {home,calls,task,run,state,put}=await sample(t);
  const touch={repo:'phone',bundle:'local.example.reader',dedicated:true,simulator:randomUUID(),
    steps:[['tap','打开'],['visible','目录']]};
  const probe=join(home,'ios-ui-'+task.id+'.json');
  store(probe,touch);
  const first=await run();
  assert.equal(first.status,'pass');
  const second=await run({handoff:['phone','api']});
  assert.equal(second.commits,undefined);
  await run();
  assert.deepEqual(calls,{ios:3,java:3,pair:3});
  first.touch.digest='tampered';
  assert.equal((await run()).touch.digest,hash(JSON.stringify(touch.steps)));
  touch.steps[1][1]='章节';
  store(probe,touch);
  assert.equal((await run()).touch.digest,hash(JSON.stringify(touch.steps)));
  await run({force:true});
  assert.deepEqual(calls,{ios:5,java:5,pair:5});
  state.status='fix';
  put('api/spec.json','broken');
  assert.equal((await run()).status,'fix');
  state.status='pass';
  assert.equal((await run()).reuse,undefined);
  state.environment=null;
  await run();
  await run();
  assert.deepEqual(calls,{ios:8,java:9,pair:9});
});

test('同单复用不绕过凭据检查、目标目录和原失败样本',async t=>{
  const {cwd,calls,run,put}=await sample(t);
  await run();
  store(join(dir(join(dirname(cwd),'regressions')),'api.json'),{input:0});
  await run();
  assert.deepEqual(calls,{ios:1,java:2,pair:2});
  put('notes/start.md','-----BEGIN RSA PRIVATE KEY-----');
  assert.match((await run()).summary,/凭据/);
  put('notes/start.md','text');
  put('notes/sample.swift','not checked');
  assert.match((await run()).summary,/源码不在/);
});

test('场景或设计基准变化会重验，缓存实拍丢失时重新调用可信工具并拒绝不完整回执',async t=>{
  const {home,cwd,task,run,calls,state,put}=await sample(t);
  const probe=join(home,'ios-ui-'+task.id+'.json');
  store(probe,{repo:'phone',bundle:'local.example.reader',dedicated:true,simulator:randomUUID(),
    steps:[['tap','打开'],['visible','目录']]});
  task.nativeSuite={cases:[{name:'首页',steps:[['visible','我的书架']]}]};
  // 使用独立夹具检验回执失效，不伪造模拟器运行。
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKKsAAAAASUVORK5CYII=','base64');
  const digest=hash(bytes),file='screens/'+digest+'.png';
  dir(join(dirname(cwd),'screens'));
  const screenshot=join(dirname(cwd),file);
  writeFileSync(screenshot,bytes);
  state.screens=[{name:'首页',digest,file}];
  assert.equal((await run()).status,'pass');
  put('notes/start.md','more text');
  assert.equal((await run()).reuse.length,3);
  task.nativeSuite.cases[0].steps[0][1]='当天借阅';
  assert.equal((await run()).reuse,undefined);
  task.visualBase='updated';
  assert.equal((await run()).reuse,undefined);
  assert.equal(calls.ios,3);
  rmSync(screenshot);
  const result=await run();
  assert.equal(result.status,'skip');
  assert.equal(result.commits,undefined);
  assert.equal(calls.ios,4);
});

test('检查中追加技术证据不复用旧结果，也不签发旧候选',async t=>{
  const {task,run,state}=await sample(t);
  state.onCheck=()=>{task.evidenceRevision=1;};
  assert.equal((await run()).status,'fix');
  assert.equal((await run()).reuse,undefined);
});
