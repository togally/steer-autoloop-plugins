import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runTurn} from '../steer-engine-management/lab/codex.mjs';
import {windowsCommand} from '../steer-engine-management/lab/codex-local.mjs';

function fixture(t){
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'Lab 隔离 ')));
  t.after(()=>rmSync(base,{recursive:true,force:true,maxRetries:3}));
  const cwd=join(base,'task'),auth=join(base,'identity'),script=join(base,'codex.cjs');
  mkdirSync(cwd);mkdirSync(auth);
  const env={STEER_CODEX_BIN:script,STEER_CODEX_HOME:auth,STEER_LAB_HOME:join(base,'lab'),STEER_LAB_MODEL:'test',
    TOKEN:'fake-secret',OPENAI_API_KEY:'user-identity',SYSTEMROOT:process.env.SystemRoot};
  const login=id=>writeFileSync(join(auth,'auth.json'),JSON.stringify({tokens:{access_token:'fixture-login',account_id:id}}));
  login('one');
  writeFileSync(script,[
    "const fs=require('node:fs'),assert=require('node:assert/strict'),join=require('node:path').join;",
    "const args=process.argv.slice(2);",
    "if(args[0]==='features'){console.log('skip_host_skill_discovery stable true');process.exit(0);}",
    "assert.ok(args.includes('app-server')&&args.includes('--stdio')&&args.includes('--strict-config'));",
    "assert.ok(args.includes('agents.max_depth=0')&&!args.includes('code_mode_host'));",
    "if(process.platform==='win32')assert.ok(args.includes('windows.sandbox=\"mxc\"'));",
    "assert.ok(args.includes('skip_host_skill_discovery')&&args.includes('mcp_servers={}'));",
    "for(const word of ['fake-secret','fixture-login','user-identity'])assert.ok(!JSON.stringify([args,process.env]).includes(word));",
    "const tools=args.find(s=>s.startsWith('shell_environment_policy.set={PATH='));",
    "assert.ok(tools&&args.includes('shell_environment_policy.inherit='+JSON.stringify('none')));",
    "const offline=process.platform==='darwin'?',OPENSSL_CONF='+JSON.stringify('/dev/null'):'';",
    "const required=process.platform==='win32'?',SYSTEMROOT='+JSON.stringify(process.env.SystemRoot):offline;",
    "const onlineTools=tools.includes('GIT_TERMINAL_PROMPT=');",
    "if(!onlineTools)assert.ok(tools.endsWith(required+'}'));",
    "const bins=JSON.parse(tools.slice(tools.indexOf('PATH=')+5,onlineTools?tools.indexOf(',GIT_TERMINAL_PROMPT='):-1-required.length)).split(require('node:path').delimiter);",
    "assert.ok(bins.includes(require('node:path').dirname(process.execPath))&&!bins.includes(process.cwd())&&!bins.includes(''));",
    "if(process.platform!=='win32')assert.deepEqual(bins.slice(-2),['/usr/bin','/bin']);",
    "const send=m=>console.log(JSON.stringify(m));",
    "const path=join(process.env.CODEX_HOME,'thread.json');let task,uid,prompt,token,turnId='a',threadId='thread-'+process.pid;",
    "const notify=(method,data)=>send({method,params:{threadId,turnId,...data}});",
    "function firstItem(){const item={type:'agentMessage',phase:'final_answer',id:'old'};notify('item/started',{item});notify('item/completed',{item:{...item,text:'旧意见'}});}",
    "function answer(part){",
    " const item={type:'agentMessage',phase:'final_answer',id:'message'};",
    " notify('item/started',{item});",
    " notify('item/agentMessage/delta',{threadId:'other',itemId:item.id,delta:'private'});",
    " notify('item/agentMessage/delta',{turnId:'other',itemId:item.id,delta:'private'});",
    " notify('item/agentMessage/delta',{itemId:item.id,delta:task.first});",
    " notify('item/completed',{item:{...item,text:task.first+'/'+part}});",
    " notify('turn/completed',{turn:{id:turnId,status:'completed'}});",
    "}",
    "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
    " const {method,id,params:p}=JSON.parse(line);if(!method||id==null)return;",
    " const done=result=>send({id,result});",
    " if(method==='initialize')return done({});",
    " if(method==='account/login/start'){assert.equal(p.accessToken,'fixture-login');uid=p.chatgptAccountId;return done({type:p.type});}",
    " if(method==='thread/start'||method==='thread/resume'){",
    "  assert.equal(p.permissions,'steer-lab');assert.equal(p.approvalPolicy,'never');assert.equal(p.model,'test');",
    "  assert.ok(uid);assert.deepEqual(p.runtimeWorkspaceRoots,[p.cwd]);",
    "  const profile=args.find(arg=>arg.startsWith('permissions.steer-lab='));",
    "  const online=profile.includes('network={enabled=true}');",
    "  assert.ok(profile.includes(JSON.stringify(p.cwd))&&(online||profile.includes('network={enabled=false}')));",
    "  if(online)assert.ok(profile.includes('\\\"write\\\"')&&tools.includes('GIT_TERMINAL_PROMPT='));",
    "  if(method==='thread/resume'){",
    "   if(!fs.existsSync(path))return send({id,error:{message:'fake-secret'}});",
    "   task=JSON.parse(fs.readFileSync(path));assert.equal(task.id,p.threadId);threadId=task.id;",
    "  }else{assert.equal(p.ephemeral,false);task={id:threadId};}",
    "  const sandbox={type:profile.includes('\"write\"')?'workspaceWrite':'readOnly',writableRoots:[],",
    "   networkAccess:uid==='unsafe'?!online:online,excludeSlashTmp:true,excludeTmpdirEnvVar:true};",
    "  if(uid==='extra')sandbox.writableRoots=['/outside'];",
    "  if(uid==='wrong')threadId='wrong';",
    "  done({thread:{id:threadId,cwd:p.cwd,ephemeral:false},cwd:p.cwd,approvalPolicy:'never',model:p.model,",
    "    sandbox,instructionSources:[],runtimeWorkspaceRoots:[p.cwd],activePermissionProfile:{id:'steer-lab'}});return;",
    " }",
    " if(method==='turn/start'){",
    "  assert.equal(p.threadId,threadId);prompt=p.input[0].text;task.first??=prompt;",
    "  fs.writeFileSync(path,JSON.stringify(task));done({turn:{id:turnId}});",
    "  notify('turn/started',{turn:{id:turnId}});",
    "  if(prompt==='approval')return send({id:100,method:'item/commandExecution/requestApproval',params:{command:'secret'}});",
    "  if(prompt==='abort'||prompt==='steer'||prompt==='updated')return;",
    "  if(prompt==='error')return notify('turn/completed',{turn:{id:turnId,status:'failed',error:{message:'fake-secret'}}});",
    "  if(prompt.startsWith('probe')){",
    "    const command=exitCode=>notify('item/completed',{item:{type:'commandExecution',exitCode,aggregatedOutput:'SYSTEMROOT is missing: private'}});",
    "    command(1);if(prompt==='probe-recovered')command(0);",
    "  }",
    "  if(prompt==='unexpected')firstItem();",
    "  answer(prompt);return;",
    " }",
    " if(method==='turn/steer'){",
    "  assert.equal(p.threadId,threadId);assert.equal(p.expectedTurnId,turnId);",
    "  done({turnId});if(prompt==='updated')firstItem();answer(p.input[0].text);return;",
    " }",
    " if(method==='turn/interrupt'){fs.writeFileSync(join(__dirname,'interrupted'),String(process.pid));done({});return;}",
    " process.exit(4);",
    "});"
  ].join('\n'));
  return {base,env,cwd,login,run:(prompt,extra={})=>runTurn({cwd,prompt,env,...extra})};
}

test('以独立身份启动持久线程、流式取回、再按原编号续办。运行中的反馈只能送到当前 turn',async t=>{
  const {run}=fixture(t);
  const ids=[],deltas=[];
  let control;
  const result=await run('steer',{onThread:id=>ids.push(id),onControl:async c=>{
    control=c;
    await c.steer('改为窄屏');
  },onDelta:async text=>deltas.push(text)});
  assert.deepEqual(ids,[result.threadId]);
  assert.deepEqual(deltas,['steer','/改为窄屏']);
  assert.equal(result.text,deltas.join(''));
  await assert.rejects(control.steer('迟到意见'),/已结束/);
  const continued=await run('下一轮',{threadId:result.threadId,readOnly:false});
  assert.deepEqual(continued,{threadId:result.threadId,text:'steer/下一轮'});
});

test('不同目录或账号不能恢复别人的线程，参数、授权与服务端错误不泄漏模型输入或身份',async t=>{
  const {run,base,login}=fixture(t);
  const {threadId}=await run('第一项');
  const other=join(base,'other');
  mkdirSync(other);
  await assert.rejects(run('继续',{cwd:other,threadId}),/resume/);
  login('next');
  await assert.rejects(run('继续',{threadId}),/resume/);
  await assert.rejects(run('approval'),/未经授权/);
  await assert.rejects(run('error'),{message:'Codex 执行 失败'});
  await assert.rejects(run('test',{threadId:'../other'}),/编号/);
  await assert.rejects(run('test',{cwd:base}),/独立/);
  login('unsafe');
  await assert.rejects(run('test'),/隔离/);
  login('extra');
  await assert.rejects(run('test',{readOnly:false}),/隔离/);
});

test('主岗在原只读会话续办时获得本单写入和网络，缺权或超范围的回执均拒绝',async t=>{
  const {run,login}=fixture(t);
  const {threadId}=await run('立项');
  const lead={readOnly:false,leadAccess:true};
  const result=await run('执行',{threadId,...lead});
  assert.equal(result.text,'立项/执行');
  await assert.rejects(run('只读',{leadAccess:true}),/权限/);
  login('unsafe');
  await assert.rejects(run('断网',lead),/隔离/);
  login('extra');
  await assert.rejects(run('越界',lead),/隔离/);
});

test('停止正在执行的任务时通知原 turn 中断，结束后禁用补充意见',async t=>{
  const {run,base}=fixture(t);
  const c=new AbortController();
  let control;
  await assert.rejects(run('abort',{signal:c.signal,onControl:ctl=>{control=ctl;c.abort();}}),{name:'AbortError'});
  assert.ok(existsSync(join(base,'interrupted')));
  await assert.rejects(control.steer('再次运行'),/已结束/);
  await assert.rejects(run('already stopped',{signal:c.signal}),{name:'AbortError'});
});

test('只标记未恢复的系统启动失败，不返回命令及输出',async t=>{
  const {run}=fixture(t);
  const result=await run('probe');
  assert.equal(result.shellBlocked,true);
  assert.doesNotMatch(JSON.stringify(result),/private|SYSTEMROOT/);
  assert.equal((await run('probe-recovered')).shellBlocked,undefined);
});

test('Windows 只启动 exe 或 npm 对应的 JS，不把 cmd 路径传给 shell',()=>{
  const exe='C:\\Program Files\\工具\\codex.exe',cmd='C:\\bin\\codex.cmd';
  const script='C:\\bin\\node_modules\\@openai\\codex\\bin\\codex.js';
  assert.deepEqual(windowsCommand(exe),[exe,[]]);
  assert.deepEqual(windowsCommand(cmd,null,p=>p===script),[process.execPath,[script]]);
  assert.deepEqual(windowsCommand(cmd,script,p=>p===script),[process.execPath,[script]]);
  for(const invalid of ['relative.cmd','\\\\remote\\codex.cmd','C:\\tools\\run.bat',cmd])
    assert.throws(()=>windowsCommand(invalid,null,()=>false));
});

test('补充需求后同轮可有第二条完整答复，未补充时仍拒绝不同消息编号',async t=>{
  const {run}=fixture(t);
  let visible='';
  const result=await run('updated',{onControl:c=>c.steer('最新'),
    onDelta:(part,reset)=>{visible=reset?'':visible+part;}});
  assert.equal(result.text,'updated/最新');
  assert.equal(visible,result.text);
  await assert.rejects(run('unexpected'),/标识不一致/);
});
