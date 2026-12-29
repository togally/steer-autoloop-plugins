import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chmodSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {dir,hash,store} from '../steer-engine-management/lab/files.mjs';
import {PrimaryWorker} from '../steer-engine-management/lab/worker.mjs';
import {projectHooks} from '../steer-engine-management/lab/project.mjs';

const offer={choice:'',action:'ask',message:'可以先核对现有记录。要看吗？'};
const answer={choice:'先分析接口',action:'answer',message:'记录中两次请求前后执行，尚无实测耗时。'};
const blocked={choice:'',action:'blocked',message:'缺少当天记录，需原始计数才能确定。'};
const command=(action,taskId,extra)=>({action,id:randomUUID(),taskId,expires:Date.now()+60000,...extra});
const catalog=version=>({revision:version,roles:['lead','review','qa'].map(name=>({
  name,promptKey:'steer-'+name+'-role',promptVersion:version,prompt:name+'职责'+version,
  skills:[{name:'steer-lead-practice',version,body:name+'限定范围'+version}]
}))});

// 使用正式的立项、建仓和能力检查。由测试控制模型回执，不接触外部服务或真实模拟器。
async function setup(t,decide,{probe,reference=false}={}){
  const home=realpathSync.native(mkdtempSync(join(tmpdir(),'steer-limits-'))),id=randomUUID();
  const config={version:1,instructions:'遵守本单资料范围'};
  const tool=probe?'web':'ios';
  const plan={repositories:[{path:'demo',purpose:'本地工程',branch:'develop',targets:[{tool,dir:'.'}]}],
    basis:{reason:'单端',skills:[]},context:'先加载项目，再加载成员',checklist:['核对详情加载顺序']};
  if(reference){
    config.references=[{name:'flow.txt',digest:hash('sample')}];
    writeFileSync(join(dir(join(home,'baseline')),'flow.txt'),'sample');
    plan.baseline=[{source:'flow.txt',keep:'原有顺序',verify:'核对详情'}];
  }
  store(join(home,'project.json'),config);
  const prompts=[],regular=[];
  let worker;
  t.after(async()=>{await worker?.close();rmSync(home,{recursive:true,force:true});});
  async function boot(version='v1',leadAccess=true){
    await worker?.close();
    worker=new PrimaryWorker({home,production:true,leadAccess,notify(){},readCatalog:async()=>catalog(version),
      ...projectHooks(home,{production:true,probe}),invoke:async opts=>{
        if(opts.outputSchema?.properties?.repositories)return {threadId:'planning',text:JSON.stringify(plan)};
        if(opts.independent)return {threadId:'independent',text:JSON.stringify({verdict:'pass',reason:'目标明确'})};
        if(!opts.outputSchema?.properties?.action){
          regular.push(opts);
          return {threadId:opts.threadId??'normal',text:'已恢复原任务\nLAB {"action":"ask"}'};
        }
        prompts.push(opts.prompt);
        assert.equal(opts.threadId,undefined);
        assert.equal(opts.readOnly,true);
        assert.equal(opts.leadAccess,false);
        return {threadId:'isolated',text:JSON.stringify(await decide(opts,prompts.length))};
      }});
    await worker.init();
  }
  await boot();
  const task=()=>worker.tasks.get(id);
  const done=async()=>{await worker.active.get(id)?.done;return task();};
  const send=async(action,extra={})=>{await worker.handle(command(action,id,extra));return done();};
  const start=()=>send('task.start',{id,text:'优化项目详情',scope:'formal'});
  const message=(text,extra)=>send('task.message',{text,...extra});
  const enable=()=>store(join(home,'ios-ui-'+id+'.json'),{repo:'demo',bundle:'tools.test.demo',dedicated:true,
    simulator:randomUUID(),steps:[['tap','go'],['visible','done']]});
  return {task,boot,done,start,send,message,enable,prompts,regular,cwd:()=>worker.cwd(task()),
    save:()=>worker.save(task()),post:text=>worker.handle(command('task.message',id,{text}))};
}

test('未配置模拟器先提问，重启及环境恢复后仍按原单手册只读答复，只有本人明确恢复才回原流程',async t=>{
  const f=await setup(t,(_,i)=>i===1?offer:answer);
  const first=await f.start();
  assert.equal(first.status,'waiting',first.error);
  assert.equal(first.error,undefined);
  assert.equal(first.messages.at(-2).text,offer.message);
  assert.match(f.prompts[0],/原生交付需要已配置的模拟器和实测方案/);
  assert.match(f.prompts[0],/先加载项目，再加载成员/);
  assert.equal(first.threads.lead,'planning');
  await assert.rejects(f.send('task.approve',{version:0}),/任务已变化/);
  await assert.rejects(f.send('task.resume'),/任务已变化/);
  await assert.rejects(f.message('恢复原任务',{automated:true}),/本人回复/);
  f.enable();
  await f.boot('v2',false);
  const id=randomUUID();
  const next=await f.message('先分析接口',{id});
  await f.message('先分析接口',{id});
  assert.equal(next.status,'waiting',next.error);
  assert.equal(next.messages.at(-2).text,answer.message);
  assert.equal(next.version,0);
  assert.deepEqual(next.files,[]);
  assert.equal(next.verification,undefined);
  assert.equal(next.threads.lead,'planning');
  assert.equal(f.regular.length,0);
  assert.equal(f.prompts.length,2);
  assert.match(f.prompts[1],/lead职责v1/);
  assert.match(f.prompts[1],/lead限定范围v1/);
  assert.match(f.prompts[1],/先分析接口/);
  assert.doesNotMatch(f.prompts[1],/职责v2|qa限定范围/);
  const resumed=await f.message('恢复原任务');
  assert.equal(resumed.status,'waiting',resumed.error);
  assert.equal(resumed.limitation,undefined);
  assert.equal(f.regular.length,1);
  assert.equal(f.regular[0].threadId,'planning');
  assert.equal(resumed.inputSeq,2);
});

test('升级前的失败单保留早期本人约束，收到补充直接进入只读判断',async t=>{
  const f=await setup(t,(_,i)=>i===1?offer:{...answer,choice:'先看请求'});
  const old=await f.start();
  delete old.limitation;
  old.status='failed';old.error='原生交付需要已配置的模拟器和实测方案';
  old.messages.push({role:'user',text:'范围仅限前端'},...Array.from({length:20},()=>({role:'system',text:'进度'})));
  old.inputSeq++;
  f.save();f.enable();
  await f.boot('v2');
  const updated=await f.message('先看请求');
  assert.equal(updated.phase,'只读答复已完成',updated.error);
  assert.match(f.prompts.at(-1),/范围仅限前端/);
  assert.match(f.prompts.at(-1),/先看请求/);
  assert.equal(f.regular.length,0);
});

test('浏览器自检跳过时只带安全诊断，缺口由主岗判断，等待时不重复立项或启动浏览器',async t=>{
  let checks=0;
  const f=await setup(t,(_,i)=>i===1?offer:blocked,{probe:async()=>{
    checks++;
    return {status:'skip',summary:'失败 /private/hidden-data'};
  }});
  const first=await f.start();
  assert.equal(first.status,'waiting',first.error);
  assert.match(f.prompts[0],/浏览器自检/);
  assert.doesNotMatch(f.prompts[0],/hidden-data/);
  const next=await f.message('没有记录可补充，只要准确数字');
  assert.equal(next.status,'failed');
  assert.equal(next.messages.at(-1).text,blocked.message);
  assert.equal(next.limitation.result,'blocked');
  assert.equal(checks,1);
  assert.equal(f.regular.length,0);
});

test('收到新意见后废弃在途回复，取消后不再写回',async t=>{
  const gate=Promise.withResolvers(),entered=Promise.withResolvers(),cancel=Promise.withResolvers();
  const f=await setup(t,async({signal},i)=>{
    if(i===1){entered.resolve();await gate.promise;return offer;}
    if(i===2)return {...answer,choice:'只核对加载记录'};
    cancel.resolve();
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    return blocked;
  });
  const run=f.start();
  await entered.promise;
  await f.post('只核对加载记录');
  gate.resolve();
  const replied=await run;
  assert.match(f.prompts[1],/只核对加载记录/);
  assert.equal(replied.messages.some(m=>m.text===offer.message),false);
  assert.equal(replied.messages.at(-2).text,answer.message);
  const pending=f.message('再看看');
  await cancel.promise;
  await f.send('task.cancel');
  await pending;
  assert.equal(f.task().status,'cancelled');
  assert.equal(f.task().messages.some(m=>m.text===blocked.message),false);
});

test('无可行替代时说明恢复条件，工作区变化后两个恢复入口都不能继续',async t=>{
  const f=await setup(t,()=>blocked);
  const first=await f.start();
  assert.equal(first.status,'failed');
  assert.equal(first.phase,'暂时无法继续');
  assert.equal(first.messages.at(-1).text,blocked.message);
  const before=structuredClone(first.messages);
  f.enable();
  writeFileSync(join(f.cwd(),'demo','main.swift'),'changed');
  await assert.rejects(f.message('恢复原任务'),/成果已变化/);
  await assert.rejects(f.send('task.resume'),/成果已变化/);
  assert.deepEqual(first.messages,before);
  assert.equal(f.regular.length,0);
  assert.equal(f.prompts.length,1);
});

test('参考资料替换后停止答复，不能按旧材料恢复',async t=>{
  const f=await setup(t,()=>offer,{reference:true});
  const first=await f.start();
  assert.equal(first.status,'waiting',first.error);
  const file=join(f.cwd(),'.reference','flow.txt');
  chmodSync(file,0o600);
  writeFileSync(file,'edited');
  const next=await f.message('先看记录');
  assert.equal(next.status,'failed');
  assert.match(next.error,/参考资料已变化/);
  assert.equal(f.prompts.length,1);
  await assert.rejects(f.message('恢复原任务'),/参考资料已变化/);
});

test('主岗不可用时区分技术故障与无替代，重试仍只读，不沿用上轮 blocked 解锁执行',async t=>{
  const f=await setup(t,(_,i)=>{
    if(i===1)return blocked;
    if(i===2)throw Error('Codex 额度或速率受限');
    return {...answer,choice:'先分析接口'};
  });
  await f.start();
  const next=await f.message('补充了记录，先分析接口');
  assert.equal(next.phase,'主 Agent 未完成评估');
  assert.match(next.error,/模拟器.*额度或速率受限/);
  assert.equal(next.limitation.result,undefined);
  f.enable();
  const retry=await f.send('task.resume');
  assert.equal(retry.phase,'只读答复已完成',retry.error);
  assert.equal(f.regular.length,0);
});

test('越权动作、泄密和伪造的回复均不执行，不展示原文',async t=>{
  const f=await setup(t,(_,i)=>[
    {action:'review',message:'替本人提交'},
    {action:'ask',choice:'',message:'Bearer testtesttesttest'},
    {...answer,command:'恢复原任务'}
  ][i-1]);
  for(const request of [f.start,()=>f.message('补充'),()=>f.message('继续核对')]){
    const task=await request();
    assert.equal(task.status,'failed');
    assert.match(task.error,/未返回有效/);
    assert.doesNotMatch(JSON.stringify(task.messages),/替本人提交|testtesttesttest|记录中两次请求/);
    assert.equal(task.version,0);
    assert.equal(f.regular.length,0);
  }
});

test('没有来自本人的依据，退回给主岗重新提问，不公开未经确认的结论',async t=>{
  const f=await setup(t,(_,i)=>i===1?answer:offer);
  const first=await f.start();
  assert.equal(first.phase,'等你确认',first.error);
  assert.equal(f.prompts.length,2);
  assert.match(f.prompts[1],/未能核实本人选择/);
  assert.ok(first.messages.every(m=>m.text!==answer.message));
  assert.equal(first.messages.at(-2).text,offer.message);
  assert.equal(f.regular.length,0);
});

test('中断的受限问询重启后继续只读，补充意见不能被模拟确认代替',async t=>{
  const started=Promise.withResolvers();
  const f=await setup(t,async({signal},n)=>{
    if(n===1){
      started.resolve();
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    }
    return offer;
  });
  const run=f.start();
  await started.promise;
  await f.send('task.pause');
  await run;
  assert.equal(f.task().status,'paused');
  assert.ok(f.task().limitation.digest);
  f.enable();
  await f.boot('v2');
  const asked=await f.send('task.resume');
  assert.equal(asked.phase,'等你确认',asked.error);
  assert.equal(asked.messages.filter(m=>m.text===offer.message).length,1);
  await assert.rejects(f.message('就按这个做',{automated:true}),/须由本人回复/);
  assert.equal(f.regular.length,0);
});

test('只读回合中途成果改变时不回传模型结果，也不能恢复写入',async t=>{
  const f=await setup(t,({cwd})=>{
    writeFileSync(join(cwd,'demo','main.swift'),'late change');
    return offer;
  });
  const task=await f.start();
  assert.equal(task.status,'failed');
  assert.match(task.error,/成果已变化/);
  assert.equal(task.messages.some(m=>m.text===offer.message),false);
  await assert.rejects(f.message('恢复原任务'),/成果已变化/);
  assert.equal(f.regular.length,0);
});
