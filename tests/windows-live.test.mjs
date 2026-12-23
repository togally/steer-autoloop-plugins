import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {closeLiveCodex,streamLiveCodex,verifyWindowsLiveIsolation,windowsLiveLaunch} from '../steer-engine-management/live-codex.mjs';
import {discussionHandler,discussionTopics} from '../steer-engine-management/live-discussion.mjs';

const native={skip:process.platform!=='win32'};

test('Windows 实时讨论只沿用系统环境。原生和 npm 入口使用指定沙箱、只读目录和临时身份',()=>{
  const root='C:\\临时 目录',cwd=root+'\\empty',codexHome=root+'\\codex';
  const exe='C:\\Tools\\codex.exe',script='C:\\Program Files\\codex\\bin\\codex.js';
  for(const runtime of [{codex:exe},{codex:'C:\\Tools\\codex.cmd',codexScript:script,windowsSandbox:'elevated'}]){
    const {env,launch:[bin,args]}=windowsLiveLaunch(runtime,root,cwd,codexHome);
    assert.equal(bin,runtime.codexScript?process.execPath:exe);
    if(runtime.codexScript) assert.equal(args[0],script);
    assert.ok(args.includes('windows.sandbox="'+(runtime.windowsSandbox??'mxc')+'"'));
    assert.ok(args.includes('app-server') && args.includes('--stdio') && args.includes('--strict-config'));
    assert.ok(args.includes('permissions.steer-live={filesystem={":minimal"="read",'+JSON.stringify(cwd)+'="read"},network={enabled=false}}'));
    assert.ok(!args.join(' ').includes('"write"'));
    for(const key of ['HOME','USERPROFILE','TEMP','TMP','APPDATA','LOCALAPPDATA']) assert.equal(env[key],root);
    assert.equal(env.CODEX_HOME,codexHome);
    assert.ok(env.PATH.includes(';'));
    for (const key of ['OPENAI_API_KEY','GITHUB_TOKEN','AGENT_AUTOLOOP_HOME','STEER_WORKER_CODE']) assert.ok(!(key in env));
  }
  assert.throws(()=>windowsLiveLaunch({codex:exe,windowsSandbox:'unelevated'},root,cwd,codexHome));
});

test('Windows 已登记节点的讨论按连接隔离，清退时不启动延迟加载的对话',async()=>{
  const conn={workerKey:'win-sample',engineId:'18',clientId:'test-steer-worker-'+'1'.repeat(32)};
  const {down}=discussionTopics(conn);
  assert.ok(down.endsWith('/workers/win-sample/sessions/'+conn.clientId+'/down/chat'));
  const controller=new AbortController(),frames=[];
  let calls=0;
  const discuss=discussionHandler({home:'C:\\test',signal:controller.signal,load:async()=>{
    controller.abort();
    return {streamLiveCodex(){calls++;},closeLiveCodex(){calls++;}};
  }});
  await discuss({schemaVersion:1,type:'RD_CHAT',requestId:randomUUID(),sessionId:randomUUID(),
    expiresAt:Date.now()+30000,prompt:'测试'},frame=>frames.push(frame));
  assert.equal(calls,0);
  assert.deepEqual(frames.map(f=>f.status),['STREAMING']);
});

function fixture(t){
  const home=realpathSync.native(mkdtempSync(join(tmpdir(),'Steer 对话 ')));
  const node=join(home,'steer-node'),root=join(home,'session'),cwd=join(root,'empty'),codexHome=join(root,'codex');
  t.after(()=>{closeLiveCodex({home});rmSync(home,{recursive:true,force:true,maxRetries:3});});
  for(const dir of [node,root,cwd,codexHome]) mkdirSync(dir);
  return {home,node,root,cwd,codexHome};
}

test('Windows 未隔离的进程、空回执和取消均不能进入实时线程，探针清理临时文件',native,async t=>{
  const {home,node,root,cwd,codexHome}=fixture(t);
  const codexScript=join(home,'fixture.cjs'),runtime={home,codex:process.execPath,codexScript};
  for(const body of [
    "const args=process.argv.slice(process.argv.indexOf('--')+1);"+
    "process.exitCode=require('node:child_process').spawnSync(args[0],args.slice(1),{stdio:'inherit'}).status;",
    "process.exit(0);",
    "setInterval(()=>{},5000);"
  ]){
    writeFileSync(codexScript,body);
    await assert.rejects(verifyWindowsLiveIsolation(runtime,root,cwd,codexHome,
      AbortSignal.timeout(body.startsWith('setInterval') ? 300 : 15000)));
    assert.deepEqual(readdirSync(cwd),[]);
    assert.deepEqual(readdirSync(node),[]);
    assert.deepEqual(readdirSync(root).sort(),['codex','empty']);
  }
});

test('Windows 模拟入口隔离会话，同一线程复用，清退后删除临时目录并停止子进程',native,async t=>{
  const {home,node}=fixture(t);
  const codexScript=join(home,'stub.cjs');
  writeFileSync(join(node,'worker-runtime.json'),JSON.stringify({appHome:home,codex:process.execPath,codexScript,codexHome:home}));
  writeFileSync(join(home,'auth.json'),JSON.stringify({tokens:{access_token:'fixture',account_id:'sample'}}));
  // 这里只模拟探针回执与 JSON-RPC，真实 MXC 另测。
  writeFileSync(codexScript,[
    "const fs=require('node:fs'),assert=require('node:assert/strict');",
    "const args=process.argv.slice(2);",
    "assert.ok(args.includes('windows.sandbox=\"mxc\"'));",
    "assert.equal(process.env.OPENAI_API_KEY,undefined);",
    "if(args.includes('sandbox')){",
    "  const dir=fs.readdirSync('.').find(n=>n.startsWith('.check-'));",
    "  console.log(fs.readFileSync(dir+'/visible','utf8'));",
    "}else{",
    "  assert.ok(args.includes('app-server'));assert.deepEqual(fs.readdirSync('.'),[]);",
    "  const sub=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{}, 1000)'],{windowsHide:true,stdio:'ignore'});",
    "  const send=m=>console.log(JSON.stringify(m));let count=0;",
    "  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
    "    const {method,id,params}=JSON.parse(line);if(id==null)return;",
    "    if(method==='thread/start')return send({id,result:{thread:{ephemeral:true,id:'t',environments:[]},",
    "      sandbox:{type:'readOnly',networkAccess:false},activePermissionProfile:{id:'steer-live'},",
    "      instructionSources:[],runtimeWorkspaceRoots:[],approvalPolicy:'never'}});",
    "    if(method!=='turn/start')return send({id,result:{}});",
    "    const turnId=String(++count);send({id,result:{turn:{id:turnId}}});",
    "    const text=JSON.stringify({turnId,root:process.env.HOME,pid:sub.pid});",
    "    send({method:'item/completed',params:{threadId:'t',turnId,item:{id:'r',type:'agentMessage',phase:'final_answer',text}}});",
    "    send({method:'turn/completed',params:{threadId:'t',turn:{id:turnId,status:'completed'}}});",
    "  });",
    "}"
  ].join('\n'));
  const chat=async sessionId=>JSON.parse(await streamLiveCodex({home,sessionId,prompt:'隔离样例',onDelta(){}}));
  const first=randomUUID(),one=await chat(first),two=await chat(first),other=await chat(randomUUID());
  assert.equal(two.root,one.root);
  assert.equal(two.turnId,'2');
  assert.notEqual(other.root,one.root);
  assert.equal(other.turnId,'1');
  closeLiveCodex({home});
  for(const {root,pid} of [one,other]){
    for(let i=0;i<80 && existsSync(root);i++) await delay(50);
    assert.equal(existsSync(root),false);
    assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  }
});

const script=process.env.STEER_TEST_WINDOWS_CODEX_SCRIPT;
test('Windows 真实 Codex 只读探针拒绝写入、跨目录及 junction 访问',
  {skip:process.platform!=='win32'||!script},async t=>{
    const {home,node,root,cwd,codexHome}=fixture(t);
    await verifyWindowsLiveIsolation({home,codex:process.execPath,codexScript:realpathSync(script)},root,cwd,codexHome);
    assert.deepEqual(readdirSync(cwd),[]);
    assert.deepEqual(readdirSync(node),[]);
  });
