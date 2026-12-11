import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(),'steer-install-roles-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('无参数菜单直接进入三种安装角色，并保持同一个实例目录',t=>{
  const dir = scratch(t);
  mkdirSync(join(dir,'scripts'));
  copyFileSync(new URL('../steer.sh',import.meta.url),join(dir,'steer.sh'));
  writeFileSync(join(dir,'scripts','install-node.sh'),'printf "选择角色 %s，实例 %s\\n" "$1" "$AGENT_AUTOLOOP_HOME"\n');
  for (const [choice,role] of [['1','engine'],['2','worker'],['3','both']]) {
    const output=execFileSync('bash',['steer.sh'],{cwd:dir,encoding:'utf8',input:choice+'\n',
      env:{...process.env,AGENT_AUTOLOOP_HOME:join(dir,'instance')}});
    assert.match(output,/同机安装引擎和 Worker/);
    assert.ok(output.includes(`选择角色 ${role}，实例 ${join(dir,'instance')}`));
  }
});

test('安装菜单可以直接进入同实例的引擎切换入口',t=>{
  const dir = scratch(t);
  const home = join(dir,'instance');
  const plugin = join(home,'plugins','steer-engine-management');
  mkdirSync(plugin,{recursive:true});
  mkdirSync(join(home,'app','bin'),{recursive:true});
  copyFileSync(new URL('../steer.sh',import.meta.url),join(dir,'steer.sh'));
  writeFileSync(join(home,'app','bin','agent-autoloop.ts'),'');
  writeFileSync(join(plugin,'configure.sh'),'printf "动作 %s，实例 %s\n" "$1" "$AGENT_AUTOLOOP_HOME"\n');
  const output=execFileSync('bash',['steer.sh'],{cwd:dir,encoding:'utf8',input:'5\n',
    env:{...process.env,AGENT_AUTOLOOP_HOME:home}});
  assert.match(output,/本机接入另一引擎/);
  assert.ok(output.includes(`动作 switch，实例 ${home}`));
});

test('角色初始化保留已存在的配置，纯 Worker 只等 MQTT 登记',t=>{
  const dir = scratch(t);
  const script = new URL('../scripts/init-autoloop.mjs',import.meta.url);
  for (const role of ['engine','worker','both']) {
    const home = join(dir,role);
    const host = join(home,'app','host');
    mkdirSync(host,{recursive:true});
    writeFileSync(join(host,'config.ts'),`import {writeFileSync} from 'node:fs';
      export const parseListen=(listen:string)=>/127\\.0\\.0\\.1:\\d+/.test(listen);
      export const writeConfig=(value: unknown)=>writeFileSync(${JSON.stringify(join(home,'config.json'))}, JSON.stringify(value));`);
    writeFileSync(join(host,'home.ts'),`export const RULES_FILE=${JSON.stringify(join(home,'rules.json'))};`);
    writeFileSync(join(host,'runtime.ts'),`import {existsSync} from 'node:fs';
      import {RULES_FILE} from './home.ts';
      if (!existsSync(RULES_FILE)) throw new Error('规则文件尚未创建');
      export const addKey=(role:string)=>'native-'+role;`);
    const env={...process.env,AGENT_AUTOLOOP_HOME:home,STEER_HUB_PORT:'3350'};
    const init=(selected=role)=>spawnSync(process.execPath,[script.pathname,selected],{env,encoding:'utf8'});
    const result = init();
    assert.equal(result.status,0,result.stderr);
    const file = join(home,'config.json');
    if (role === 'worker') {
      assert.equal(existsSync(file),false);
      assert.equal(existsSync(join(home,'rules.json')),false);
      continue;
    }
    const initial=readFileSync(file,'utf8');
    const config=JSON.parse(initial);
    assert.deepEqual(config.hub,{listen:'127.0.0.1:3350',publicUrl:'http://127.0.0.1:3350'});
    assert.equal(config.owner,'native-owner');
    assert.equal(config.worker?.key,role==='both'?'native-worker':undefined);
    assert.equal(init().status,0);
    assert.equal(init('worker').status,1);
    assert.equal(readFileSync(file,'utf8'),initial);
  }
});
