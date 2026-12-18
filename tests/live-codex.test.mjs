import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {closeLiveCodex,streamLiveCodex} from '../steer-engine-management/live-codex.mjs';

// 伪造本机 app-server，只用测试身份。拒绝项目目录、配置复用和环境变量传递。
function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'steer-chat-test-'));
  t.after(()=>{closeLiveCodex({home});rmSync(home,{recursive:true,force:true});});
  const codex=join(home,'mock.mjs');
  mkdirSync(join(home,'steer-node'));
  writeFileSync(join(home,'steer-node','worker-runtime.json'),JSON.stringify({appHome:home,codex,codexHome:home}));
  const login=account=>writeFileSync(join(home,'auth.json'),JSON.stringify({tokens:{access_token:'fixture-token',account_id:account}}));
  login('primary');
  writeFileSync(codex,String.raw`#!/usr/bin/env node
import {createInterface} from "node:readline";
import {readdirSync} from "node:fs";
import assert from "node:assert/strict";
const args=process.argv.slice(2), flags=args.join(" ");
assert.equal(args[0],"app-server");
for (const flag of ["--stdio","--strict-config","--disable shell_tool","--disable hooks","--disable apps","--disable plugins",
    "--disable multi_agent","mcp_servers={}","cli_auth_credentials_store=\"ephemeral\""]) assert.ok(flags.includes(flag));
assert.ok(!flags.includes("fixture-token") && !flags.includes("base_url"));
assert.deepEqual(readdirSync(process.cwd()),[]);
assert.deepEqual(readdirSync(process.env.CODEX_HOME),[]);
assert.equal(process.env.OPENAI_API_KEY,undefined);
const threadId=String(process.pid);let count=0, first,account;
const send=message=>console.log(JSON.stringify(message));
for await(const line of createInterface({input:process.stdin})){
  const {method,id,params}=JSON.parse(line);
  if (method==="initialize") send({id,result:{}});
  if (method==="account/login/start"){
    assert.equal(params.type,"chatgptAuthTokens");assert.equal(params.accessToken,"fixture-token");account=params.chatgptAccountId;
    send({id,result:{}});
  }
  if (method==="thread/start"){
    assert.ok(account);assert.equal(params.permissions,"steer-live");assert.equal(params.approvalPolicy,"never");
    assert.deepEqual(params.dynamicTools,[]);assert.deepEqual(params.environments,[]);assert.ok(params.ephemeral);
    send({id,result:{thread:{ephemeral:true,id:threadId,environments:account==="unsafe"?[{}]:[]},model:params.model,
      sandbox:{type:"readOnly",networkAccess:false},activePermissionProfile:{id:params.permissions},
      instructionSources:[],runtimeWorkspaceRoots:[],approvalPolicy:params.approvalPolicy}});
  }
  if (method!=="turn/start") continue;
  assert.deepEqual(params.environments,[]);assert.equal(params.threadId,threadId);
  const turnId=String(++count),text=params.input[0].text;
  first??=text;
  send({id,result:{turn:{id:turnId}}});
  const notify=(method,data)=>send({method,params:{turnId,threadId,...data}});
  if(text==="failure"){send({method:"item/tool/call",id:123,params:{detail:"secret"}});continue;}
  if(text==="tool"){notify("item/started",{item:{type:"commandExecution"}});continue;}
  if(text==="exit") process.exit(1);
  notify("item/started",{item:{type:"reasoning",id:"r"}});
  notify("item/reasoning/textDelta",{itemId:"r",delta:"hidden"});
  notify("item/started",{item:{type:"agentMessage",phase:"commentary",id:"c"}});
  notify("item/agentMessage/delta",{itemId:"c",delta:"hidden"});
  const item={type:"agentMessage",phase:"final_answer",id:"reply"};
  notify("item/started",{item});
  const delta=extra=>notify("item/agentMessage/delta",{itemId:"reply",delta:"hidden",...extra});
  delta({threadId:"wrong"});delta({turnId:"wrong"});delta({itemId:"wrong"});
  delta({delta:first});delta({delta:"/"});
  if(text==="stall")continue;
  notify("item/completed",{item:{...item,text:text==="changed"?"other":first+"/"+count}});
  notify("turn/completed",{turn:{id:turnId,status:"completed"}});
}
`,{mode:0o700});
  const chat=(sessionId,prompt,extra={})=>streamLiveCodex({home,sessionId,prompt,onDelta:()=>{},...extra});
  return {home,chat,login};
}

test('只流出本轮最终答案，按顺序等待异步回调，复用相同会话并隔离其他任务',async t=>{
  const {home,chat,login}=fixture(t), a=randomUUID(), b=randomUUID(), parts=[];
  const result=await chat(a,'苔藓笔记',{onDelta:async part=>{if(!parts.length)await delay(10);parts.push(part);}});
  assert.equal(result,'苔藓笔记/1');
  assert.deepEqual(parts,['苔藓笔记','/','1']);
  assert.equal(await chat(b,'另一份需求'),'另一份需求/1');
  assert.equal(await chat(a,'只改行数'),'苔藓笔记/2');
  closeLiveCodex({home,sessionId:a});
  assert.equal(await chat(a,'重新对齐'),'重新对齐/1');
  assert.equal(await chat(b,'继续'),'另一份需求/2');
  login('second');
  assert.equal(await chat(b,'切换身份'),'切换身份/1');
});

test('拒绝非隔离线程、工具、执行异常、改写已发送的文本，错误不外泄且失败线程不被复用',async t=>{
  const {chat,login}=fixture(t), session=randomUUID();
  login('unsafe');
  await assert.rejects(chat(session,'不应发出'),/暂不可用/);
  login('primary');
  for(const prompt of ['failure','tool','changed','exit']){
    await assert.rejects(chat(session,prompt),{message:'Codex 实时对话暂不可用，请重试'});
  }
  await assert.rejects(chat(session,'发送中断',{onDelta:async()=>{throw Error('secret');}}),/暂不可用/);
  assert.equal(await chat(session,'恢复'),'恢复/1');
});

test('同一会话禁止重入，取消后丢弃未完成的上下文，达到轮数上限后回收',async t=>{
  const {chat}=fixture(t), session=randomUUID(), ctrl=new AbortController();
  const stalled=chat(session,'stall',{signal:ctrl.signal,onDelta:()=>ctrl.abort()});
  await assert.rejects(chat(session,'重复'),/仍在回复/);
  await assert.rejects(stalled,/已取消/);
  await assert.rejects(chat(session,'已取消',{signal:ctrl.signal}),/已取消/);
  for(let i=1;i<=12;i++) assert.equal(await chat(session,String(i)),'1/'+i);
  assert.equal(await chat(session,'新线程'),'新线程/1');
  await assert.rejects(chat('../other','拒绝'),/暂不可用/);
  await assert.rejects(chat(session,'拒绝',{model:'--config'}),/暂不可用/);
});
