import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {configureRepair,prepareRepair} from '../steer-engine-management/rd-repair.mjs';
import {adviseRepair} from '../steer-engine-management/rd-adviser.mjs';
import {closeLiveCodex,streamLiveCodex} from '../steer-engine-management/live-codex.mjs';

// 仅使用临时目录、虚构凭据和本机协议替身。模型不接触原任务、个人配置或真实工作区。
function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'steer-adviser-test-'));
  t.after(()=>{closeLiveCodex({home});rmSync(home,{recursive:true,force:true});});
  const codex=join(home,'fake.mjs');
  mkdirSync(join(home,'steer-node'));
  writeFileSync(join(home,'steer-node','worker-runtime.json'),JSON.stringify({appHome:home,codex,codexHome:home}));
  writeFileSync(join(home,'auth.json'),JSON.stringify({tokens:{account_id:'fixture',access_token:'fixture-access'}}));
  writeFileSync(codex,String.raw`#!/usr/bin/env node
import assert from 'node:assert/strict';
import {readdirSync} from 'node:fs';
import {createInterface} from 'node:readline';
const flags=process.argv.slice(2).join(" ");
for(const arg of ['app-server --stdio','--strict-config','--disable shell_tool','--disable multi_agent',
                   'mcp_servers={}','network={enabled=false}','cli_auth_credentials_store="ephemeral"']){
  assert.ok(flags.includes(arg));
}
assert.deepEqual(readdirSync(process.cwd()),[]);
assert.deepEqual(readdirSync(process.env.CODEX_HOME),[]);
assert.equal(process.env.OPENAI_API_KEY,undefined);
const threadId=String(process.pid);
const send=event=>console.log(JSON.stringify(event));
let count=0,diagnosis;
for await(const line of createInterface({input:process.stdin})){
  const {id,method,params}=JSON.parse(line);
  if(method==='initialize')send({id,result:{}});
  if(method==='account/login/start'){
    assert.equal(params.accessToken,'fixture-access');
    send({id,result:{}});
  }
  if(method==='thread/start'){
    assert.equal(params.cwd,process.cwd());
    assert.deepEqual(params.dynamicTools,[]);
    assert.deepEqual(params.environments,[]);
    assert.equal(params.approvalPolicy,'never');
    assert.equal(params.ephemeral,true);
    diagnosis=params.developerInstructions.includes('只读诊断');
    if(diagnosis)assert.ok(['test-codex','swapped',undefined].includes(params.model));
    send({id,result:{thread:{id:threadId,ephemeral:true,environments:[]},
      model:params.model==='swapped'?'untrusted':params.model,activePermissionProfile:{id:params.permissions},
      sandbox:{type:'readOnly',networkAccess:false},instructionSources:[],runtimeWorkspaceRoots:[],approvalPolicy:'never'}});
  }
  if(method!=='turn/start')continue;
  const turnId=String(++count);
  send({id,result:{turn:{id:turnId}}});
  const notify=(method,extra)=>send({method,params:{threadId,turnId,...extra}});
  let text=threadId+'/'+count;
  if(diagnosis){
    assert.equal(count,1);
    assert.equal(params.effort,'low');
    const prompt=params.input[0].text;
    const data=JSON.parse(prompt.split('\n').at(-1));
    assert.ok(!prompt.includes('DO-NOT-LEAK'));
    assert.ok(!prompt.includes('fixture-access'));
    assert.equal(data.drafts[0].excerpt,'草稿片段');
    assert.deepEqual(data.decisions,['沿用现有交互']);
    assert.deepEqual(data.preferences,['默认列表']);
    assert.match(data.history,/上次失败/);
    const advice={action:'repair',cause:'焦点没有恢复',change:'核对关闭时的焦点还原',retest:'重新实测键盘路径'};
    if(data.failure==='need')text=JSON.stringify({action:'ask',reason:'permission',raw:'DO-NOT-LEAK'});
    else if(data.failure==='malformed')text='模型原始异常 DO-NOT-LEAK';
    else if(data.failure==='command')text=JSON.stringify({...advice,command:['unexpected']});
    else if(data.failure==='secret')text=JSON.stringify({...advice,retest:'token=DO-NOT-LEAK'});
    else if(data.failure==='tool'){notify('item/started',{item:{type:'commandExecution'}});continue;}
    else if(data.failure==='wait')continue;
    else {
      assert.ok(prompt.startsWith('你是'+data.failure+'。'));
      text=JSON.stringify(advice);
    }
  }
  const item={id:'final',type:'agentMessage',phase:'final_answer',text};
  notify('item/completed',{item});
  notify('turn/completed',{turn:{id:turnId,status:'completed'}});
}
`,{mode:0o700});
  let serial=400;
  function create(summary='交互测试专家',kind='browser',attempt=4,model='test-codex'){
    const repair={kind,summary,attempt,code:'TEST_FAILED',history:'上次失败',deadline:Date.now()+150000,
      phase:attempt===4?'SPECIALIST':'LEAD'};
    const input={autoRepair:1,mode:'auto',repair,authorizedAction:false,target:'a / w',workDraft:{resumeFrom:'199'},
      config:kind==='java'?{key:8,type:'rd.develop'}:{key:58,type:'rd.design'},
      handoff:{version:'1.0.0'},branchPolicy:{skill:'@role/steer-check-repair'},githubDelivery:true,
      userDecisions:['沿用现有交互'],preferences:[{text:'默认列表'}],goal:'页面目标',
      feedback:'Bearer DO-NOT-LEAK',previous:[{output:'DO-NOT-LEAK'}]};
    const scope={home,input,event:String(serial++),restored:true,draftWorker:{workerKey:'w'},verification:{plan:{kind}},
      repairFiles:[{name:'prototype.html',content:'草稿片段'},{name:'private.html',content:'token=DO-NOT-LEAK'}]};
    const agent={id:'a',use:'codex',access:'edit',...(model?{model}:{})};
    const job={attempt:1,agent,rule:{prompt:'原派单'},development:input};
    configureRepair(scope,job);
    return {scope,job,run:options=>adviseRepair(scope,job,options)};
  }
  return {home,create};
}

test('专家与负责人独立诊断同一授权模型，每事件最多一次，不改原派单和验收要求',async t=>{
  const {create,home}=fixture(t);
  const chat=sessionId=>streamLiveCodex({home,sessionId,prompt:'讨论需求',onDelta:()=>{}});
  // 占满实时对话池。只读诊断不得借用或驱逐普通需求对话。
  const sessions=Array.from({length:4},()=>randomUUID());
  const first=await Promise.all(sessions.map(chat));
  for(const [role,kind,n] of [['交互测试专家','browser',4],['Java 测试专家','java',4],['研发负责人','browser',5]]){
    const {job,run}=create(role,kind,n);
    const before=structuredClone(job);
    await run();
    assert.ok(job.rule.prompt.startsWith('原派单\n'+role));
    assert.match(job.rule.prompt,/核对关闭时的焦点还原/);
    assert.match(job.rule.prompt,/原验收工具重新实测/);
    assert.deepEqual({...job,rule:before.rule},before);
    await assert.rejects(run(),/诊断已达上限/);
  }
  const cli=create('交互测试专家','browser',4,null);
  cli.scope.input.model='不能从任务文本中挑选';
  await cli.run();
  assert.match(cli.job.rule.prompt,/交互测试专家/);
  for(const [index,id] of sessions.entries())assert.equal(await chat(id),first[index].replace('/1','/2'));
});

test('旧流程、角色或模型不符、权限变更、草稿未恢复及过期事件一律停止',async t=>{
  const {create}=fixture(t);
  for(const alter of [
    s=>delete s.input.autoRepair,s=>s.input.authorizedAction=true,s=>s.input.mode='manual',
    s=>s.input.repair.phase='AUTO_REPAIR',s=>s.input.repair.attempt=5,s=>s.input.repair.deadline=Date.now()-1,
    s=>s.input.repair.code='AUTH',s=>s.restored=false,s=>s.verification.plan.kind='java',
    s=>s.draftWorker.workerKey='other',(_,j)=>j.agent.use='command',(_,j)=>j.agent.access='read',
    (_,j)=>delete j.agent.model,(_,j)=>j.agent.command=['invalid'],
  ]){
    const {scope,job,run}=create();
    alter(scope,job);
    await assert.rejects(run(),/无法核对/);
    assert.equal(job.rule.prompt,'原派单');
  }
});

test('权限决策、工具调用、恶意或异常回复和取消不回传原文，不启动执行者',async t=>{
  const {create}=fixture(t);
  for(const name of ['need','command','malformed','secret','tool','wait','swapped']){
    const {job,run}=create(name,'browser',4,name==='swapped'?'swapped':'test-codex');
    const signal=name==='wait'?AbortSignal.timeout(200):undefined;
    await assert.rejects(run({signal}),error=>{
      assert.match(error.message,name==='need'?/超出本轮授权/:/已停止自动修复/);
      assert.doesNotMatch(error.message,/DO-NOT-LEAK/);
      return true;
    });
    assert.equal(job.rule.prompt,'原派单');
  }
});


test('恢复草稿后请专家协助，给原执行者追加复测建议，限制剩余时间并清理片段',async t=>{
  const {create}=fixture(t);
  const {scope,job}=create();
  job.agent.timeout=120;
  await prepareRepair(scope,job);
  assert.equal(job.agent.timeout,2);
  assert.equal(job.agent.id,'a');
  assert.equal(job.development.target,'a / w');
  assert.equal(job.development.authorizedAction,false);
  assert.equal(scope.repairFiles,undefined);
  assert.match(job.rule.prompt,/交互测试专家/);
  assert.match(job.rule.prompt,/重新实测键盘路径/);
  const held=create('need');
  await assert.rejects(prepareRepair(held.scope,held.job),/超出本轮授权/);
  assert.equal(held.scope.repairFiles,undefined);
  assert.doesNotMatch(held.job.rule.prompt,/DO-NOT-LEAK/);
});

test('自动修复在推送前重新核对停止与绝对时限，状态不明时暂停',async()=>{
  const {deliveryGuard}=await import('../steer-engine-management/worker-mqtt-bridge.mjs');
  const controller=new AbortController();
  let calls=0,cancel=[];
  const rpc={request:async packet=>{
    assert.match(packet.path,/capacity=0&running=42&wait=0/);
    calls++;
    return {status:200,payload:{cancel}};
  }};
  const active=deliveryGuard(rpc,42,controller.signal,Date.now()+10000);
  await active();
  cancel=[42];
  await assert.rejects(active(),/已暂停交付/);
  await assert.rejects(deliveryGuard(rpc,42,controller.signal,Date.now()-1000)(),/已超时/);
  controller.abort();
  await assert.rejects(active(),{name:'AbortError'});
  assert.equal(calls,2);
});
