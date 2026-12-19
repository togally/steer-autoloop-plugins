import {createRequire} from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,cpSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

test('插件依赖残缺时安装命令修复，完整时重复安装沿用',t=>{
  const home=mkdtempSync(join(tmpdir(),'steer-install-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  mkdirSync(join(home,'app/bin'),{recursive:true});
  writeFileSync(join(home,'app/bin/agent-autoloop.ts'),'');
  writeFileSync(join(home,'config.json'),'{}');
  const root=fileURLToPath(new URL('../',import.meta.url));
  const plugin=join(home,'plugins/steer-engine-management');
  cpSync(join(root,'steer-engine-management'),plugin,{recursive:true,filter:path=>!path.endsWith('/node_modules')});
  mkdirSync(join(plugin,'node_modules'));
  const options={cwd:root,encoding:'utf8',env:{...process.env,AGENT_AUTOLOOP_HOME:home}};
  assert.match(execFileSync('./steer.sh',['install'],options),/插件已安装/);
  execFileSync(process.execPath,['--input-type=module','-e',"await import('./reporter.mjs')"],{cwd:plugin});
  assert.match(execFileSync('./steer.sh',['install'],options),/已是当前版本/);
  assert.match(execFileSync('./steer.sh',['check-recovery'],options),/纠错自检通过/);
  // 让已安装代码失效，排除自检误读安装包源目录的情况。
  writeFileSync(join(plugin,'development-preflight.mjs'),'export const broken=true;');
  assert.throws(()=>execFileSync('./steer.sh',['check-recovery'],{...options,stdio:'pipe'}));
  assert.match(execFileSync('./steer.sh',['install'],options),/纠错自检通过/);
  assert.equal(readFileSync(join(home,'config.json'),'utf8'),'{}');
});

test('旧版 MiniMax 双行接线可以升级，重跑结果一致',t=>{
  const home=mkdtempSync(join(tmpdir(),'steer-runtime-upgrade-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  for (const dir of ['app/host','app/protocol','app/worker','steer-node']) {
    mkdirSync(join(home,dir),{recursive:true});
  }
  writeFileSync(join(home,'steer-node/worker-runtime.json'),'{"executionMode":"minimax"}');
  writeFileSync(join(home,'config.json'),'{"worker":{}}');
  writeFileSync(join(home,'app/worker/agents.ts'),'  command(turn: Turn): string[];');
  writeFileSync(join(home,'app/host/up.ts'),[
    'import path from "node:path";',
    '    jobs.push(keepRunning(say, () => worker.run(stop.signal), stop.signal));',
    '    const worker = createWorker({ hub: hubClient(config.url, key), name, capacity, unreachable, log: say });',
  ].join('\n'));
  const client=join(home,'app/protocol/client.ts'),launch=join(home,'app/host/up.ts');
  writeFileSync(client,[
    'export function hubClient(url: string, key: string) {',
    'return call("GET", `/v1/work?${new URLSearchParams(query)}`, { timeout: wait + 30 });',
    'nextCard: wait => call("GET", "/v1/cards/next", { timeout: wait + 30 }),',
  ].join('\n'));
  const worker=join(home,'app/worker/worker.ts');
  // 模拟已发布版本留下的两行 MiniMax 条件，同时保留原来的派单证据。
  writeFileSync(worker,String.raw`    const steerCodex = agent.use === "codex" && existsSync(path.join(HOME, "steer-node/worker-runtime.json"));
    if (steerCodex && !adapter.launchCwd) throw new Error("Steer Codex 隔离运行器未加载");
    const ruleCwd = rule.cwd.replace(/^~(?=[/\\])/, homedir());
    const steerMinimax =
      agent.use === "command" && agent.command?.[3] === "steer-minimax";
    const cwd = steerMinimax ? HOME : adapter.launchCwd?.() ?? ruleCwd;
      cwd: steerMinimax || adapter.launchCwd ? rule.cwd : cwd,
      model: agent.model,
    const argv = adapter.command(turn);
    if (steerCodex) log("Codex 派单 " + JSON.stringify({
      run: entry.job.run, turn: entry.turn, agentId: agent.id, model: turn.model ?? null, effort: turn.effort ?? null
    }));
    const login = steerCodex || steerMinimax
      ? ["/bin/sh", command]
      : [process.env.SHELL ?? "/bin/sh", "-lc", 'exec /bin/sh "$AGENT_AUTOLOOP_COMMAND"'];`);
  const script=fileURLToPath(new URL('../steer-engine-management/install-worker-runtime.mjs',import.meta.url));
  const run=()=>execFileSync(process.execPath,[script],{encoding:'utf8',
    env:{...process.env,HOME:home,AGENT_AUTOLOOP_HOME:home,STEER_AUTOLOOP_APP_HOME:join(home,'app')}});
  run();
  const wired=readFileSync(launch,'utf8'),budget=readFileSync(client,'utf8');
  assert.ok(wired.includes('hubClient(url, key, !!mqttBridge)'));
  assert.ok(budget.includes('steerBridge = false'));
  assert.ok(budget.includes('steerBridge && capacity ? 120 : 30'));
  assert.match(budget,/nextCard: .*wait \+ 30/);
  writeFileSync(launch,wired.replace('key, !!mqttBridge)', 'key)'));
  run();
  assert.equal(readFileSync(launch,'utf8'),wired);
  assert.equal(readFileSync(client,'utf8'),budget);
  const updated=readFileSync(worker,'utf8');
  assert.doesNotMatch(updated,/codex|steer-glm|steer-minimax/i);
  assert.equal(updated.match(/if \(policy.logPrefix\)/g).length,1);
  assert.match(updated,/policy.direct/);
  const policy = createRequire(import.meta.url)(join(home,'plugins/steer-engine-management/worker-launch.cjs'));
  assert.throws(()=>policy({use:'codex'}, {}, true),/隔离运行器/);
  assert.deepEqual(policy({use:'codex'}, {launchCwd:()=>home}, true),
    {managed:false,direct:true,logPrefix:'Codex 派单 '});
  for (const name of ['steer-minimax','steer-glm']) {
    assert.deepEqual(policy({use:'command',command:['a','b','c',name]}, {}, true),
      {managed:true,direct:true,logPrefix:null});
  }
  assert.deepEqual(policy({use:'command',command:['a','b','c','other']}, {}, true),
    {managed:false,direct:false,logPrefix:null});
  run();
  assert.equal(readFileSync(worker,'utf8'),updated);
});
