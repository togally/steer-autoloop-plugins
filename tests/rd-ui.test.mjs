import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {registerHooks} from 'node:module';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rename,writeFile,link,symlink,unlink,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {maxHtml} from '../steer-engine-management/rd-browser.mjs';
import {prepareUi as realUi} from '../steer-engine-management/rd-ui.mjs';

// 只在本独立测试模块替换浏览器。业务入口不接收驱动、URL 或脚本参数。
const fake='data:text/javascript,'+encodeURIComponent(`
  export const maxHtml=${maxHtml}, calls=[];
  export async function checkBrowser(html,options){
    calls.push({html,options});
    if(html==='WAIT')await new Promise(resolve=>options.signal.addEventListener('abort',resolve,{once:true}));
    if(html==='FAIL')throw Error('private details');
    return {ok:true,summary:'1280×800、375×667'};
  }`);
const {calls}=await import(fake);
const unit=new URL('../steer-engine-management/rd-ui.mjs?unit',import.meta.url).href;
const stub=registerHooks({resolve(name,context,next){
  if(context.parentURL===unit&&name==='./rd-browser.mjs')return {url:fake,shortCircuit:true};
  return next(name,context);
}});
const {prepareUi}=await import(unit).finally(()=>stub.deregister());
const example='<!doctype html><button onclick="this.textContent=\'详情\'">查看</button>';
const steps=['--steps','Tab','focus:查看','Enter','text:详情'];
const run=promisify(execFile);

async function fixture(t){
  calls.length=0;
  const baseDir=await mkdtemp(join(await realpath(tmpdir()),'steer-ui-unit-'));
  const task=randomUUID(),cwd=join(baseDir,'.steer-tasks',task,'round-demo01','workspace');
  const dir=join(cwd,'code/example/web');
  await mkdir(dir,{recursive:true});
  const scope={baseDir,task,cwd,draftWorker:true,repos:[{kind:'code',prefix:'code/example/web',dir}],
    input:{task,config:{key:24,stepType:'rd.develop'},handoff:{},githubDelivery:true,
      branchPolicy:{skill:'@role/steer-branch-management'},authorizedAction:false,codeDelivery:1}};
  const job={agent:{access:'edit'},rule:{prompt:''}};
  const page=join(cwd,'.steer-ui.html'),tool=join(cwd,'.steer-ui.sh');
  let handle,token;
  t.after(async()=>{await handle?.close();await rm(baseDir,{recursive:true,force:true});});
  async function start(signal,prepare=prepareUi){
    handle=await prepare(scope,job,{signal});
    token=(await readFile(tool,'utf8')).match(/key=(\.steer-ui-[0-9a-f]+)\./)[1];
    return handle;
  }
  const output=id=>join(cwd,token+'.'+id+'.out');
  const send=async(id,args=steps)=>{
    const ask=join(cwd,token+'.ask');
    await writeFile(ask+'.tmp',[id,...args,''].join('\n'));
    await rename(ask+'.tmp',ask);
  };
  async function request(id,args){
    await send(id,args);
    for(let n=0;n<120;n++){
      const text=await readFile(output(id),'utf8').catch(()=>'');
      if(text)return text;
      await wait(25);
    }
    assert.fail('辅助工具未响应');
  }
  const invoke=(args=steps)=>run('/bin/sh',['.steer-ui.sh',...args],{cwd,timeout:90000,env:{PATH:'/bin:/usr/bin'}});
  return {scope,job,cwd,baseDir,page,tool,start,request,send,invoke,output};
}

test('只有正式可编辑的普通前端和测试派单收到工具，授权、只读、文档、意外工作区均无副作用',async t=>{
  const {scope,job,cwd,start}=await fixture(t);
  for(const patch of [{authorizedAction:true},{authorizedAction:undefined},{kickoff:true},{handoff:null},
    {authorization:{}},{review:{userInquiry:true}},{deliveryOnly:true},{documentationDelivery:1},{analysis:true},
    {alignment:true},{migration:true},{readOnly:true},{rerunOf:'1'},{task:randomUUID()},{codeDelivery:null},
    {branchPolicy:{skill:'@role/steer-kickoff-readonly'}},{config:{key:8,type:'rd.develop'}},
    {config:{key:24,type:'rd.design'}},{config:{key:15,type:'rd.verify'}}]){
    assert.equal(await prepareUi({...scope,input:{...scope.input,...patch}},job),undefined);
  }
  for(const patch of [{cwd:cwd+'/../workspace'},{draftWorker:false},{repos:[]},{baseDir:cwd}]){
    assert.equal(await prepareUi({...scope,...patch},job),undefined);
  }
  assert.equal(await prepareUi(scope,{...job,agent:{access:'read'}}),undefined);
  assert.equal(await prepareUi(scope,job,{signal:AbortSignal.abort()}),undefined);
  assert.deepEqual(await readdir(cwd),['code']);
  assert.equal(job.rule.prompt,'');
  scope.input.branchPolicy.skill='@role/steer-branch-integration';
  assert.equal(await prepareUi(scope,job),undefined);
  const management='@role/steer-branch-management',integration='@role/steer-branch-integration';
  for(const key of [10,11,12,14,22,23]){
    scope.input.config={type:'rd.role.qa',stepType:'rd.verify',key};
    delete scope.input.codeDelivery;
    scope.input.branchPolicy.skill=key>=12?management:integration;
    assert.equal(await prepareUi(scope,job),undefined);
    scope.input.branchPolicy.skill=key>=12?integration:management;
    for(const patch of [{quality:{documentScope:true}},{codeDelivery:1},{readOnly:true},{authorizedAction:true}])
      assert.equal(await prepareUi({...scope,input:{...scope.input,...patch}},job),undefined);
    await (await start()).close();
    assert.deepEqual(await readdir(cwd),['code']);
  }
});

test('后端返工须有后续复审和有效界面仓，离线自测不能改变原分支或正式 Java 检查',async t=>{
  const {scope,job,start,page,request,cwd,baseDir}=await fixture(t);
  const web=scope.repos[0],manifest=join(web.dir,'package.json');
  const server={kind:'code',prefix:'code/example/server',dir:join(cwd,'code/example/server')};
  await mkdir(server.dir);
  scope.repos.unshift(server);
  Object.assign(scope.input,{config:{key:8,stepType:'rd.develop'},step:0,returnToReview:3,
    codeReviewEvent:'1000000000000000001'});
  scope.verification={plan:{kind:'java'}};
  const denied=async(patch={},repos=scope.repos)=>{
    assert.equal(await prepareUi({...scope,repos,input:{...scope.input,...patch}},job),undefined);
  };
  await denied();
  await mkdir(manifest);
  await denied();
  await rm(manifest,{recursive:true});
  const external=join(baseDir,'package.json');
  await writeFile(external,'{}');
  await symlink(external,manifest);
  await denied();
  await unlink(manifest);
  await writeFile(manifest,'{}');
  for(const patch of [{kind:'docs'},{prefix:'code/example/other'},{dir:baseDir}])
    await denied({},[server,{...web,...patch}]);
  for(const patch of [{step:-1},{step:0.5},{step:'0'},{step:3},{step:4},{returnToReview:null},
    {returnToReview:'3'},{returnToReview:Number.MAX_SAFE_INTEGER+1},{config:{key:8,stepType:'rd.design'}},
    {codeDelivery:undefined},{branchPolicy:{skill:'@role/steer-branch-integration'}},{readOnly:true},
    {authorizedAction:true},{authorization:{}},{quality:{documentScope:true}},{review:{}},{repair:{}}])
    await denied(patch);
  for(const codeReviewEvent of [undefined,1,'','0','01','-1','1.5',' 1','1x'])await denied({codeReviewEvent});
  assert.equal(await prepareUi(scope,{...job,agent:{access:'read'}}),undefined);
  assert.deepEqual(await readdir(cwd),['code']);
  assert.equal(job.rule.prompt,'');
  const before=structuredClone(scope);
  const handle=await start();
  assert.match(job.rule.prompt,/可选离线/);
  await writeFile(page,example);
  assert.match(await request(1),/离线自测通过/);
  assert.deepEqual(calls.map(call=>call.html),[example]);
  assert.deepEqual(scope,before);
  await handle.close();
  assert.deepEqual((await readdir(cwd)).sort(),['.steer-ui.html','code']);
});

test('代码初审和有父事件的正式复审只读核对界面组件，答疑、重放及无界面仓时不提供工具',async t=>{
  const {scope,job,start,page,request,cwd,baseDir}=await fixture(t);
  const web=scope.repos[0],manifest=join(web.dir,'package.json'),source=join(web.dir,'Button.vue');
  const component='<template><button>原件</button></template>',meta='{"name":"web"}';
  const review={mode:'verify',parent:'123'};
  delete scope.input.codeDelivery;
  Object.assign(scope.input,{config:{key:32,stepType:'rd.review'},codeReview:1});
  scope.verification={plan:{kind:'java'}};
  await writeFile(source,component);
  const denied=async(patch={},repos=scope.repos)=>{
    assert.equal(await prepareUi({...scope,repos,input:{...scope.input,...patch}},job),undefined);
  };
  await denied();
  await denied({review});
  const outside=join(baseDir,'package.json');
  await writeFile(outside,meta);
  await symlink(outside,manifest);
  await denied({review});
  await unlink(manifest);
  await writeFile(manifest,meta);
  await denied({},[{...web,kind:'docs'}]);
  await denied({review},[{...web,prefix:'code/example/other'}]);
  for(const patch of [{codeReview:undefined},{codeReview:'1'},{codeDelivery:1},{returnToReview:0},
    {config:{key:32,stepType:'rd.develop'}},{config:{key:24,stepType:'rd.review'}},
    {branchPolicy:{skill:'@role/steer-branch-integration'}},{inquiry:true},{review:{...review,userInquiry:true}},
    {review:{...review,mode:'ask'}},{review,rerunOf:'123'},{review,authorization:{}},{readOnly:true}])
    await denied(patch);
  for(const parent of [undefined,123,'','0','01','-1','1.2',' 1','1x'])await denied({review:{...review,parent}});
  assert.equal(job.rule.prompt,'');
  assert.deepEqual(await readdir(cwd),['code']);
  for(const pass of [1,2]){
    if(pass===2)scope.input.review=review;
    job.rule.prompt='';
    const before=structuredClone(scope);
    const handle=await start();
    assert.match(job.rule.prompt,/代码审查.*只读/);
    await writeFile(page,example);
    assert.match(await request(pass),/离线自测通过/);
    await handle.close();
    await unlink(page);
    assert.deepEqual(scope,before);
    assert.deepEqual(await readdir(cwd),['code']);
    assert.deepEqual((await readdir(web.dir)).sort(),['Button.vue','package.json']);
    assert.equal(await readFile(source,'utf8'),component);
    assert.equal(await readFile(manifest,'utf8'),meta);
  }
  assert.deepEqual(calls.map(call=>call.html),[example,example]);
});

test('仅把单文件和经校验的操作传给隔离浏览器，结果不写入正式检查',async t=>{
  const {scope,job,page,start,invoke,cwd}=await fixture(t);
  scope.verification={plan:{kind:'java'}};
  const before=structuredClone(scope);
  const handle=await start();
  assert.match(job.rule.prompt,/可选离线.*不能证明源码一致、真实联调/);
  assert.match((await invoke(['--help'])).stdout,/最多 8 条路径，共 96 步/);
  await writeFile(page,example);
  assert.match((await invoke()).stdout,/离线自测通过 1280×800、375×667\n本轮剩余 15 次。仅限合成页面/);
  assert.equal(calls.length,1);
  assert.equal(calls[0].html,example);
  assert.deepEqual(calls[0].options.path,steps);
  assert.equal(calls[0].options.staticView,false);
  assert.deepEqual(scope,before);
  assert.deepEqual(Object.keys(handle),['close']);
  await Promise.all([handle.close(),handle.close()]);
  assert.deepEqual((await readdir(cwd)).sort(),['.steer-ui.html','code']);
});

test('拒绝穿越、操作越界、软硬链接、超限和非法编码，浏览器异常只返回固定说明',async t=>{
  const {start,page,request,baseDir}=await fixture(t);
  await start();
  const external=join(baseDir,'other.html');
  await writeFile(external,example);
  assert.match(await request(1,['../../other.html',...steps]),/仅接受/);
  assert.match(await request(2,['--steps',...Array(97).fill('Tab')]),/操作名/);
  assert.match(await request(3,['--steps','start:https://example.invalid/','Tab']),/操作名/);
  for(const [index,create] of [symlink,link].entries()){
    await create(external,page);
    assert.match(await request(index+4),/无链接/);
    await unlink(page);
  }
  await writeFile(page,Buffer.alloc(maxHtml+1,65));
  assert.match(await request(6),/12 MiB/);
  await writeFile(page,Buffer.from([0xff]));
  assert.match(await request(7),/UTF-8/);
  assert.equal(calls.length,0);
  await writeFile(page,'FAIL');
  const failed=await request(8);
  assert.match(failed,/未能完成/);
  assert.doesNotMatch(failed,/private/);
  assert.equal(await readFile(external,'utf8'),example);
});

test('取消会终止正在进行的浏览器检查，重复关闭且不遗留响应',async t=>{
  const {start,page,send,cwd}=await fixture(t);
  const stop=new AbortController(),handle=await start(stop.signal);
  await writeFile(page,'WAIT');
  await send(123);
  for(let n=0;n<100&&!calls.length;n++)await wait(25);
  assert.equal(calls.length,1);
  stop.abort();
  await handle.close();
  assert.equal(calls[0].options.signal.aborted,true);
  assert.deepEqual((await readdir(cwd)).sort(),['.steer-ui.html','code']);
});

test('工具文件已存在或被替换时不得覆盖或删除原件',async t=>{
  const {scope,job,start,tool,baseDir}=await fixture(t);
  const existing=join(baseDir,'existing');
  await writeFile(existing,'original');
  await symlink(existing,tool);
  assert.equal(await prepareUi(scope,job),undefined);
  assert.equal(await readFile(tool,'utf8'),'original');
  await unlink(tool);
  const handle=await start();
  await rename(existing,tool);
  await handle.close();
  assert.equal(await readFile(tool,'utf8'),'original');
});

test('本轮提示剩余次数，最多十六次且耗尽后自动回收',async t=>{
  const {start,page,request,send,cwd}=await fixture(t);
  await start();
  await writeFile(page,example);
  for(let n=1;n<=16;n++)assert.ok((await request(n)).includes('本轮剩余 '+(16-n)+' 次'));
  await send(17);
  await wait(3300);
  assert.equal(calls.length,16);
  assert.deepEqual((await readdir(cwd)).sort(),['.steer-ui.html','code']);
});

test('可选的真实浏览器仅检查自制离线样本', {skip:process.env.STEER_RD_BROWSER_INTEGRATION!=='1'},async t=>{
  const {start,page,invoke}=await fixture(t);
  await start(undefined,realUi);
  await writeFile(page,example);
  assert.match((await invoke()).stdout,/离线自测通过.*1280×800、375×667/);
});
