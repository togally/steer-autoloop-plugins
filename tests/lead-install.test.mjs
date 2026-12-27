// Exercise the runtime installer without registering a node or using a real Codex account.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'steer-lead-install-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const app=join(home,'app');
  for(const dir of ['host','protocol','worker'])mkdirSync(join(app,dir),{recursive:true});
  writeFileSync(join(home,'config.json'),'{"worker":{}}');
  writeFileSync(join(app,'host/command.ts'),'export const commandLine=([exe])=>[exe,[]];');
  writeFileSync(join(app,'host/up.ts'),[
    'import path from "node:path";',
    '    jobs.push(keepRunning(say, () => worker.run(stop.signal), stop.signal));',
    '    const worker = createWorker({ hub: hubClient(config.url, key), name, capacity, unreachable, log: say });'
  ].join('\n'));
  writeFileSync(join(app,'protocol/client.ts'),[
    'export function hubClient(url: string, key: string) {',
    'return call("GET", `/v1/work?${new URLSearchParams(query)}`, { timeout: wait + 30 });'
  ].join('\n'));
  writeFileSync(join(app,'worker/agents.ts'),'  command(turn: Turn): string[];');
  writeFileSync(join(app,'worker/worker.ts'),[
    '    const cwd = rule.cwd.replace(/^~(?=[/\\\\])/, homedir());',
    '      cwd,',
    '      model: agent.model,',
    '    const argv = adapter.command(turn);',
    '    const login = [process.env.SHELL ?? "/bin/sh", "-lc", \'exec /bin/sh "$AGENT_AUTOLOOP_COMMAND"\'];'
  ].join('\n'));
  const script=fileURLToPath(new URL('../steer-engine-management/install-worker-runtime.mjs',import.meta.url));
  const file=join(home,'steer-node/worker-runtime.json');
  const read=()=>JSON.parse(readFileSync(file,'utf8'));
  function install(value,mode='codex'){
    const env={...process.env,HOME:home,USERPROFILE:home,AGENT_AUTOLOOP_HOME:home,STEER_AUTOLOOP_APP_HOME:app,
      STEER_CODEX_BIN:process.execPath,STEER_CODEX_HOME:home,STEER_WORKER_RUNTIME:mode,STEER_WINDOWS_SANDBOX:'mxc'};
    if(value===undefined)delete env.STEER_FORMAL_LEAD_ACCESS;
    else env.STEER_FORMAL_LEAD_ACCESS=value;
    const result=spawnSync(process.execPath,[script],{env,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    return read().formalLeadAccess;
  }
  return {file,install,read};
}

test('正式主岗权限默认关闭，升级沿用本机选择，显式关闭后不再继承旧授权',t=>{
  const {install,read,file}=fixture(t);
  assert.equal(install(),false);
  assert.equal(install('1'),true);
  assert.equal(install(),true);
  const previous=read();
  assert.throws(()=>install('true'),/STEER_FORMAL_LEAD_ACCESS/);
  assert.deepEqual(read(),previous);
  assert.equal(install('0'),false);
  assert.equal(install(),false);
  writeFileSync(file,JSON.stringify({...previous,formalLeadAccess:'true'}));
  assert.equal(install(),false);
});

test('切换到其他执行环境时不继承或开启 Codex 主岗权限',{skip:process.platform==='win32'},t=>{
  const {install}=fixture(t);
  assert.equal(install('1'),true);
  assert.equal(install(undefined,'minimax'),undefined);
  assert.equal(install('1','glm'),undefined);
  assert.equal(install(),false);
});

test('Unix 同版重装只在主岗权限变化时重启已在线的 Worker',{skip:process.platform==='win32'},t=>{
  const home=mkdtempSync(join(tmpdir(),'steer-lead-repeat-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  function file(name,text=''){
    const path=join(home,name);
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,text,{mode:0o700});
  }
  const script=readFileSync(new URL('../scripts/install-node.sh',import.meta.url),'utf8');
  file('scripts/install-node.sh',script);
  file('scripts/init-autoloop.mjs');
  file('steer.sh','echo "setup $1"\n');
  file('bin/uname','#!/bin/sh\necho Darwin\n');
  for(const name of ['npm','brew','curl','tar','openssl'])file('bin/'+name,'#!/bin/sh\nexit 1\n');
  file('bin/git','#!/bin/sh\necho '+script.match(/^autoloop_revision=([0-9a-f]+)$/m)[1]+'\n');
  file('bin/codex','#!/bin/sh\nexit 0\n');
  file('app/bin/agent-autoloop.ts');
  file('app/host/service.ts','export const runningUp=()=>123;');
  file('config.json','{"worker":{},"steerMqtt":{}}');
  file('steer-node/setup-role','worker');
  file('steer-node/worker-runtime.json','{"formalLeadAccess":true}');
  for(const dir of ['steer-engine-management','plugins/steer-engine-management']){
    file(dir+'/worker-enroll.mjs');
    file(dir+'/start-service.mjs','console.log("worker-restarted");');
    mkdirSync(join(home,dir,'node_modules'));
  }
  for(const value of ['1','0']){
    const result=spawnSync('bash',['-c',
      'unset STEER_AUTOLOOP_APP_HOME; export PATH="$PWD/bin:$PATH" STEER_CODEX_BIN="$PWD/bin/codex" AGENT_AUTOLOOP_HOME="$PWD"; exec bash scripts/install-node.sh worker'],
      {cwd:home,encoding:'utf8',env:{...process.env,HOME:home,STEER_FORMAL_LEAD_ACCESS:value,STEER_WORKER_RUNTIME:'codex'}});
    assert.equal(result.status,0,result.error?.message||result.stderr);
    assert.equal(result.stdout.includes('setup runtime'),value==='0');
    assert.equal(result.stdout.includes('worker-restarted'),value==='0');
  }
});
