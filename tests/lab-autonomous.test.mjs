import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {writeFileSync,rmSync,realpathSync,mkdtempSync} from 'node:fs';
import {LabWorker} from '../steer-engine-management/lab/worker.mjs';
import {dir,hash,store} from '../steer-engine-management/lab/files.mjs';
import {bindVisual,assertVisualApproval} from '../steer-engine-management/lab/visual.mjs';

const roles=['lead','qa','client','review','design'].map(name=>({name,promptKey:'steer-'+name+'-role',skills:[],prompt:''}));
const cmd=(action,o={})=>({action,id:randomUUID(),expires:Date.now()+60000,...o});
const plan='执行\nLAB {"action":"delegate","jobs":[{"role":"client","write":true,"goal":"实现"}]}';
const review='检查\nLAB {"action":"review"}';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
async function setup(t,answer,options={}){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'lab-auto-'))),id=randomUUID();
  const w=new LabWorker({home,notify(){},readCatalog:async()=>({roles}),
    invoke:async args=>{
      const role=args.prompt.match(/^岗位 (\w+)/m)?.[1];
      const threadId=args.threadId||randomUUID();
      args.onThread(threadId);
      return {threadId,text:await answer(role,args)};
    },...options});
  t.after(async()=>{await w.close();rmSync(home,{recursive:true,force:true});});
  await w.init();
  return {w,id,home,send:async(action,extra)=>{await w.handle(cmd(action,{taskId:id,...extra}));await w.active.get(id)?.done;return w.tasks.get(id);}};
}
test('原岗写入中三份证据合并，重放去重，不变更需求或中止当前写入',async t=>{
  let n=0,interrupt=0;
  const {send,id,w}=await setup(t,async(role,a)=>{
    if(role==='lead'){
      if(!n++)return plan;
      assert.match(a.prompt,/问题三/);return review;
    }
    if(role==='review')return '通过\nLAB PASS';
    a.onControl({steer(){interrupt++;return Promise.resolve();}});
    for(const text of ['问题一','问题二','问题三']){
      const c=cmd('task.evidence',{taskId:id,text,version:0});
      await w.handle(c);await w.handle(c);
    }
    writeFileSync(join(a.cwd,'a.txt'),'试验');return '完成';
  });
  const task=await send('task.start',{id,text:'生成文件'});
  assert.equal(task.status,'review',task.error);assert.equal(task.inputSeq,1);
  assert.equal(task.evidenceSeen,3);assert.equal(task.evidence.length,3);
  assert.equal(interrupt,0);assert.equal(task.agents[0].status,'done');
  await assert.rejects(send('task.evidence',{text:'过期',version:0}));
});
test('原版图片送到设计和开发，功能通过但视觉退回，原岗复测，实拍被替换则不能批准',async t=>{
  let n=0,visual=0,dev=0;
  const {w,id,home,send}=await setup(t,async(role,a)=>{
    if(role==='lead')return !n++?'等回复\nLAB {"action":"ask"}':dev?review:plan;
    if(role==='review')return '功能通过\nLAB PASS';
    if(role==='design'&&a.prompt.includes('配对画面')){
      assert.equal(a.images.length,2);assert.equal(a.readOnly,true);
      return ++visual===1?'实现偏离\nLAB FIX':'符合\nLAB PASS';
    }
    if(role==='design')return '按图执行';
    if(role==='qa')return 'LAB {"cases":[{"name":"列表","steps":[["tap","open"],["visible","列表"]]}]}';
    assert.equal(a.images.length,1);
    writeFileSync(join(a.cwd,'lib','main.swift'),String(++dev));return '已修复';
  },{
    prepareProject:async({cwd})=>{dir(join(cwd,'lib'));return {mode:'trial',revision:'r',delivery:'native',repositories:[{tool:'ios',kind:'code',path:'lib'}]};},
    verifyProject:async({task})=>{
      assert.equal(task.nativeSuite.cases.length,1);
      const digest=hash(png),file='screens/'+digest+'.png';
      writeFileSync(join(dir(join(home,'tasks',id,'screens')),digest+'.png'),png);
      return {status:'pass',summary:'可运行',touch:{status:'pass',screens:[{name:'列表',file,digest}]}};
    }
  });
  store(join(home,'ios-ui-'+id+'.json'),{repo:'lib',bundle:'org.example.t',simulator:randomUUID(),dedicated:true,steps:[['tap','open'],['visible','ok']]});
  await send('task.start',{text:'旧应用',scope:'rehearsal',id});
  const image=join(home,'baseline.png');writeFileSync(image,png);
  bindVisual(home,id,0,[{name:'列表',reference:image}]);
  const task=await send('task.message',{text:'按确认稿实现'});
  assert.equal(task.status,'review',task.error);assert.equal(dev,2);assert.equal(visual,2);
  assert.equal(task.repairs[0].events[0].sources[0].source,'visual');
  assertVisualApproval(home,task);
  writeFileSync(join(home,'tasks',id,task.verification.touch.screens[0].file),'different');
  await assert.rejects(send('task.approve',{version:1}),/实拍/);
});
