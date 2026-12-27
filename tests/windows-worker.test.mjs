import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {probeWindowsReview} from '../steer-engine-management/lab/codex-local.mjs';
import {activate,idle,leadAccessSetting} from '../scripts/windows-worker.mjs';
import {codexCommand,windowsEnvironment,windowsPath,windowsSandboxArgs,portablePath} from '../steer-engine-management/windows-worker.mjs';
import {workerRoot,ruleDirectory} from '../steer-engine-management/worker-runtime.mjs';
import {workerDirectoryExecutor} from '../steer-engine-management/directory-operations.mjs';
import {startService} from '../steer-engine-management/start-service.mjs';
import {waitForWorker} from '../steer-engine-management/worker-enroll.mjs';

const native={skip:process.platform!=='win32'};
const temp=t=>{
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),'Steer 测试 ')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
};
const file=(base,name,text)=>{
  const full=join(base,name);
  mkdirSync(join(full,'..'),{recursive:true});
  writeFileSync(full,text);
  return full;
};

test('Windows 本地目录可包含中文和空格，拒绝盘符相对路径、设备、UNC、别名和数据流',()=>{
  for(const path of ['C:\\Users\\名字\\My Work','~/steer-work/测试 1','D:/user/steer-work/'])
    assert.equal(windowsPath(path),true,path);
  for(const path of [null,'C:tmp','D:/','~/','~//etc','~/./x','\\\\share\\data','\\\\?\\C:\\dir',
    'C:/dir/../a','C:/dir\\..\\a','C:\\Nul.txt','~/test/CON .log','~/aux','~/LPT¹',
    '~/name:stream','~/dir.','~/dir ','~/dir/*','~//server','/tmp','~/bad\nname'])
    assert.equal(windowsPath(path),false,String(path));
  assert.equal(portablePath('C:\\Users\\甲\\steer-work\\测试 1','C:\\Users\\甲'),'~/steer-work/测试 1');
  for(const path of ['C:\\Users\\甲','D:\\tmp','C:\\Users\\甲2\\dir'])
    assert.equal(portablePath(path,'C:\\Users\\甲'),null);
});

test('Windows CLI 直接调用且不继承接入凭据，拒绝降低沙箱权限',()=>{
  const runtime={codex:'C:\\Tools\\codex.exe',codexHome:'C:\\Users\\a\\.codex'};
  const env=windowsEnvironment(runtime,{SystemRoot:'C:\\Windows',STEER_WORKER_CODE:'secret',GITHUB_TOKEN:'secret'});
  assert.equal(windowsEnvironment(runtime,{SYSTEMROOT:'D:\\Win'}).SystemRoot,'D:\\Win');
  assert.ok(env.PATH.includes(';C:\\Tools;'));
  assert.ok(!JSON.stringify(env).includes('secret'));
  const args=['exec','a & b','-'];
  assert.deepEqual(codexCommand(runtime,args),[runtime.codex,args]);
  const script='C:\\My Tools\\codex.js';
  assert.deepEqual(codexCommand({...runtime,codexScript:script},args),[process.execPath,[script,...args]]);
  assert.deepEqual(windowsSandboxArgs(runtime),['-c','windows.sandbox="mxc"']);
  assert.throws(()=>windowsSandboxArgs({windowsSandbox:'unelevated'}));
});

test('有未完成任务时禁止升级或停止，在线确认必须来自本次启动',async t=>{
  const home=temp(t);
  const entry=file(home,'worker/runs/1-1/entry.json','{}');
  await assert.rejects(idle(home),/执行中/);
  rmSync(entry);
  await idle(home);
  const mqtt={workerKey:'test-win',engineId:'engine-a'};
  const now=Date.now()-1000;
  file(home,'steer-node/worker-mqtt-loopback.json',JSON.stringify({key:mqtt.workerKey,engineId:mqtt.engineId,
    authenticatedAt:new Date(now).toISOString(),pid:process.pid}));
  assert.equal(await waitForWorker(home,mqtt,0,now+1),false);
  assert.equal(await waitForWorker(home,{...mqtt,engineId:'engine-b'},0,now),false);
  assert.equal(await waitForWorker(home,mqtt,0,now),true);
});

test('Windows 正式主岗按节点授权。新装默认关闭，升级沿用，明确选择可以开启和撤销',()=>{
  assert.equal(leadAccessSetting({},undefined),'0');
  assert.equal(leadAccessSetting({formalLeadAccess:'true'},undefined),'0');
  assert.equal(leadAccessSetting({formalLeadAccess:true},undefined),'1');
  assert.equal(leadAccessSetting({},'on'),'1');
  assert.equal(leadAccessSetting({formalLeadAccess:true},'off'),'0');
  assert.throws(()=>leadAccessSetting({},'maybe'),/主岗/);
});

test('正式安装包缺失原有的项目绑定能力时，停止切换并保留运行中的节点',async t=>{
  const home=temp(t),stage=join(home,'stage');
  const original=file(home,'plugins/steer-engine-management/lab/existing.mjs','original');
  file(stage,'plugins/steer-engine-management/lab/lead.mjs','candidate');
  await assert.rejects(activate(home,stage,{running:true,stop:()=>assert.fail(),start:()=>assert.fail()}),/已有仓库/);
  assert.equal(readFileSync(original,'utf8'),'original');
});

for(const fail of ['启动','文件不全',null]) test('升级保留身份和任务数据，'+(fail?fail+'失败时还原':'成功后使用新版本'),async t=>{
  const home=temp(t),stage=join(home,'stage');
  const files=['app/index','plugins/test','manage.mjs','steer-node/worker-runtime.json'];
  for (const name of files) {
    file(home,name,'old');
    if (name!=='manage.mjs'||fail!=='文件不全') file(stage,name,'new');
  }
  const config=file(home,'config.json','identity');
  const data=file(home,'worker/runs/1-1/output','history');
  const events=[];
  const result=activate(home,stage,{running:true,stop:async()=>events.push('stop'),start:async()=>{
    const version=readFileSync(join(home,'manage.mjs'),'utf8');
    events.push(version);
    if(fail==='启动' && version==='new') throw Error('offline');
  }});
  if (fail) await assert.rejects(result); else await result;
  assert.deepEqual(events,fail==='启动'?['stop','new','stop','old']:['stop',fail?'old':'new']);
  for(const name of files) assert.equal(readFileSync(join(home,name),'utf8'),fail?'old':'new');
  assert.equal(readFileSync(config,'utf8'),'identity');
  assert.equal(readFileSync(data,'utf8'),'history');
});

test('原生 Windows 目录确认与创建、规则映射和 junction 拒绝',native,t=>{
  const userHome=temp(t),home=join(userHome,'.steer-worker'),root=join(userHome,'steer-work');
  mkdirSync(root);
  const runtime={userHome,home,appHome:join(home,'app')};
  assert.equal(workerRoot('~/steer-work',runtime),root);
  assert.throws(()=>workerRoot('~/.steer-worker',runtime));
  const settings={engineEpoch:'e',engineId:'test'};
  const exec=workerDirectoryExecutor({home,settings,worker:'pc',roots:[root],workerHome:userHome});
  let id=0;
  const command=(cwd,op='CHECK',checkOperationId)=>exec({schemaVersion:1,tenant:'steer',...settings,
    operationId:String(++id),traceId:randomUUID(),createdAt:new Date().toISOString(),
    expiresAt:new Date(Date.now()+60000).toISOString(),payload:{op,workerKey:'pc',cwd,checkOperationId}});
  const dir='~/steer-work/中文 项目';
  assert.equal(command(dir).result,'MISSING');
  assert.equal(command(dir,'CREATE','1').result,'CREATED');
  assert.equal(command(dir).canonicalPath,dir);
  assert.equal(ruleDirectory(root,'~/steer-work/.steer-worker-root/中文 项目',userHome),join(root,'中文 项目'));
  symlinkSync(home,join(root,'link'),'junction');
  assert.equal(command('~/steer-work/link').result,'DENIED');
  assert.throws(()=>ruleDirectory(root,'~/steer-work/link',userHome));
  assert.equal(command('~/steer-work/..\\secret').result,'DENIED');
});

test('Windows 使用独立后台入口，长任务通过本轮文件传递',native,async t=>{
  const home=temp(t);
  const old=process.env.AGENT_AUTOLOOP_HOME;
  t.after(()=>{if(old) process.env.AGENT_AUTOLOOP_HOME=old;else delete process.env.AGENT_AUTOLOOP_HOME;});
  process.env.AGENT_AUTOLOOP_HOME=home;
  file(home,'app/host/service.ts','export function installService(){ return "started"; }');
  assert.equal(await startService(home),'started');
  file(home,'app/plugins/codex/agent.ts','export default {};');
  file(home,'steer-node/worker-runtime.json',JSON.stringify({appHome:join(home,'app')}));
  const contextFile=file(home,'worker/runs/1-1/context.json','{}');
  const adapter=(await import('../steer-engine-management/runtime-codex-agent.ts')).default;
  const prompt='长消息'.repeat(33000);
  const [node,runner,json]=adapter.command({contextFile,prompt});
  assert.equal(node,process.execPath);
  assert.equal(runner,join(home,'plugins/steer-engine-management/run-worker-codex.mjs'));
  assert.equal(JSON.parse(readFileSync(json,'utf8')).prompt,prompt);
  assert.throws(()=>adapter.command({contextFile:join(home,'context.json'),prompt}));
});

test('Windows 隔离探针必须拒绝未限制的进程，失败后清理测试文件',native,async t=>{
  const {verifyIsolation}=await import('../steer-engine-management/worker-runtime.mjs');
  const {readdirSync}=await import('node:fs');
  const home=temp(t),root=join(home,'work');
  mkdirSync(root);
  mkdirSync(join(home,'steer-node'));
  // 仅对临时目录执行同一段读写探针。未隔离的进程能够读取 canary，探针必须失败。
  const script=file(home,'test.cjs',[
    "const args=process.argv.slice(process.argv.indexOf('--')+1);",
    "const {status}=require('node:child_process').spawnSync(args[0],args.slice(1));",
    "require('node:fs').writeFileSync('result',String(status));",
    "process.exitCode=status;"
  ].join('\n'));
  assert.throws(()=>verifyIsolation({home,codex:process.execPath,codexScript:script,codexHome:home},root),
    {code:'ISOLATION_UNAVAILABLE'});
  assert.equal(readFileSync(join(home,'result'),'utf8'),'2');
  assert.deepEqual(readdirSync(root),[]);
  assert.deepEqual(readdirSync(join(home,'steer-node')),[]);
  assert.ok(!readdirSync(home).some(n=>n.startsWith('.steer-peer-')));
});

test('安装器仅提供 codex 字段时也按真实路径检查只读权限，宿主不支持 MXC 仍核对参数',native,t=>{
  const home=temp(t);
  const codexScript=file(home,'fixture.cjs',`
    const args=process.argv.slice(2);
    const assert=require('node:assert/strict');
    const path=require('node:path');
    const script=Buffer.from(args.at(-1),'base64').toString('utf16le');
    const cwd=args[args.indexOf('-C')+1];
    const settings=args.find(s=>s.startsWith('shell_environment_policy.set='));
    assert.ok(settings.includes('SYSTEMROOT='+JSON.stringify(process.env.SystemRoot)));
    assert.ok(args.includes('shell_environment_policy.inherit="none"'));
    assert.ok(args.includes('steer-lab'));
    assert.ok(script.includes(path.join(cwd,'sample.txt').replaceAll("'","''")));
    assert.equal(require('node:fs').readFileSync(path.join(cwd,'sample.txt'),'utf8'),'read-check');
    console.log('REVIEW_OK');
  `);
  const runtime={codex:process.execPath,codexScript};
  probeWindowsReview(runtime,home);
  writeFileSync(codexScript,'process.exit(3)');
  assert.throws(()=>probeWindowsReview(runtime,home),/只读检查/);
  assert.deepEqual(readdirSync(home),['fixture.cjs']);
});
