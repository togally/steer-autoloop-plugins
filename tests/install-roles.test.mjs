import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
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
  const output=execFileSync('bash',['steer.sh'],{cwd:dir,encoding:'utf8',input:'6\n',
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

test('菜单升级进入当前实例，不要求重新选择角色',t=>{
  const dir = scratch(t);
  const active = join(dir,'active');
  mkdirSync(join(dir,'scripts'));
  mkdirSync(join(dir,'default','steer-node'),{recursive:true});
  mkdirSync(active);
  writeFileSync(join(dir,'default','steer-node','active-profile'),active);
  copyFileSync(new URL('../steer.sh',import.meta.url),join(dir,'steer.sh'));
  writeFileSync(join(dir,'scripts','upgrade-node.sh'),'printf "升级实例 %s\\n" "$AGENT_AUTOLOOP_HOME"\n');
  const result = spawnSync('bash',['steer.sh'],{cwd:dir,encoding:'utf8',input:'5\n',
    env:{...process.env,PATH:join(process.execPath,'..')+':'+process.env.PATH,
      AGENT_AUTOLOOP_HOME:join(dir,'default')}});
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/5 升级现有节点/);
  assert.ok(result.stdout.includes('升级实例 '+realpathSync(active)));
});

test('升级 Worker 自动补齐 MiniMax，更新失败仍保留身份和规则',t=>{
  const dir = scratch(t);
  const home = join(dir,'instance');
  const tools = join(dir,'scripts');
  const plugin = join(home,'plugins','steer-engine-management');
  mkdirSync(tools);
  mkdirSync(plugin,{recursive:true});
  mkdirSync(join(home,'app','bin'),{recursive:true});
  writeFileSync(join(home,'app','bin','agent-autoloop.ts'),'');
  const config = '{"worker":{"name":"fixture"},"steerMqtt":{"engineId":"1"}}';
  const rules = '{"rules":[{"name":"mail-fixture"}]}';
  writeFileSync(join(home,'config.json'),config);
  writeFileSync(join(home,'rules.json'),rules);
  copyFileSync(new URL('../scripts/upgrade-node.sh',import.meta.url),join(tools,'upgrade-node.sh'));
  const log = join(dir,'commands');
  writeFileSync(join(dir,'steer.sh'),`printf '%s\\n' "$*" >> "$TRACE"
if [[ "$1" == minimax && "\${FAIL_UPGRADE:-}" == yes ]]; then exit 2; fi
`);
  for (const [file,message] of [['start-service.mjs','restart'],['worker-enroll.mjs','heartbeat']]) {
    writeFileSync(join(plugin,file),`import {appendFileSync} from 'node:fs';
      appendFileSync(process.env.TRACE,${JSON.stringify(message+'\n')});`);
  }
  const env={...process.env,PATH:join(process.execPath,'..')+':'+process.env.PATH,AGENT_AUTOLOOP_HOME:home,TRACE:log};
  const upgrade = extra => spawnSync('bash',[join(tools,'upgrade-node.sh')],{encoding:'utf8',env:{...env,...extra}});
  const entry=join(home,'worker','runs','1-1');
  mkdirSync(entry,{recursive:true});
  writeFileSync(join(entry,'entry.json'),'{}');
  const busy=upgrade({});
  assert.notEqual(busy.status,0);
  assert.match(busy.stderr,/仍有任务执行/);
  assert.equal(existsSync(log),false);
  assert.equal(existsSync(join(home,'steer-node','upgrade.lock')),false);
  rmSync(entry,{recursive:true});
  const failed = upgrade({FAIL_UPGRADE:'yes'});
  assert.equal(failed.status,0,failed.stderr);
  assert.match(failed.stderr,/启动后会自动重试/);
  assert.equal(readFileSync(log,'utf8'),'minimax upgrade\ninstall\nruntime\nrestart\nheartbeat\n');
  assert.equal(existsSync(join(home,'steer-node','upgrade.lock')),false);
  writeFileSync(log,'');
  const result = upgrade({});
  assert.equal(result.status,0,result.stderr);
  assert.equal(readFileSync(log,'utf8'),'minimax upgrade\ninstall\nruntime\nrestart\nheartbeat\n');
  assert.equal(readFileSync(join(home,'config.json'),'utf8'),config);
  assert.equal(readFileSync(join(home,'rules.json'),'utf8'),rules);
});
