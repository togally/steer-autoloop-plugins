import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {amendAgent} from '../steer-engine-management/agent-config.mjs';

const entry = fileURLToPath(new URL('../steer-engine-management/minimax-cli.mjs',import.meta.url));

test('MiniMax 安装和升级先校验 CLI，失败时保留当前版本与 API 配置', t => {
  const home = mkdtempSync(join(tmpdir(),'steer-minimax-'));
  t.after(() => rmSync(home,{recursive:true,force:true}));
  const bin = join(home,'test-bin');
  mkdirSync(bin);
  writeFileSync(join(bin,'npm'),`#!/bin/sh
set -eu
if [ "$1" = view ]; then
  printf '"%s"\n' "$FAKE_VERSION"
  exit 0
fi
shift 2
test "$1" = --prefix
mkdir -p "$2/bin" "$2/lib/node_modules/@minimax-ai/code"
printf '{"name":"@minimax-ai/code","version":"%s"}' "$FAKE_VERSION" > "$2/lib/node_modules/@minimax-ai/code/package.json"
printf %s "$FAKE_VERSION" > "$2/bin/version"
cp "${bin}/mcode" "$2/bin/mcode"
chmod +x "$2/bin/mcode"
`,{mode:0o700});
  writeFileSync(join(bin,'mcode'),`#!/bin/sh
set -eu
case "$1" in
  --version) cat "$(dirname "$0")/version" ;;
  provider)
    if [ "$2" = list ]; then
      [ "$(cat "$(dirname "$0")/version")" != 1.0.1 ]
      printf '{}'
    else
      [ "$MCODE_PROVIDER_API_KEY" = fixture-key ]
      printf 'configured' > "$MINIMAX_DATA_DIR/api"
    fi ;;
  exec)
    [ -f "$MINIMAX_DATA_DIR/api" ]
    [ -z "\${OPENAI_API_KEY:-}" ] && [ -z "\${STEER_MINIMAX_API_KEY:-}" ]
    case "$*" in *'--model minimax/MiniMax-New.1'*) ;; *) exit 2 ;; esac
    grep -q STEER_MINIMAX_OK
    printf '{"status":"succeeded","output":"STEER_MINIMAX_OK"}'
    ;;
esac
`,{mode:0o700});
  const call = (action,args = [],extra = {}) => spawnSync(process.execPath,[entry,action,...args],{
    encoding:'utf8', env:{...process.env,AGENT_AUTOLOOP_HOME:home,
      PATH:[bin,dirname(process.execPath),process.env.PATH].join(':'),...extra},
  });
  const installed = join(home,'steer-tools','minimax','current');
  assert.equal(call('install',[],{FAKE_VERSION:'1.0.0'}).status,0);
  assert.equal(call('configure',[],{STEER_MINIMAX_API_KEY:'fixture-key'}).status,0);
  const first = realpathSync(installed);
  assert.match(call('install',[],{FAKE_VERSION:'1.0.0'}).stdout,/已是当前版本/);
  assert.equal(realpathSync(installed),first);
  assert.notEqual(call('upgrade',[],{FAKE_VERSION:'1.0.1'}).status,0);
  assert.equal(realpathSync(installed),first);
  assert.equal(call('install',[],{FAKE_VERSION:'1.1.0'}).status,0);
  assert.notEqual(realpathSync(installed),first);
  const run = call('test',['MiniMax-New.1'],{OPENAI_API_KEY:'unrelated',STEER_MINIMAX_API_KEY:'fixture-key'});
  assert.equal(run.status,0,run.stderr);
  assert.deepEqual(JSON.parse(run.stdout),{output:'STEER_MINIMAX_OK'});
});

test('MiniMax 命令引用可以直接派发官方新模型，并继续拒绝未登记的其他命令', () => {
  const patch = {agentKey:'steer-1',workerKey:'test-worker',name:'MiniMax',
    implementation:'command',maxActive:1,createIfMissing:true};
  const original = {agents:{}};
  const selected = amendAgent(original,{...patch,commandRef:'policy:minimax/MiniMax-New.1'}).agents['steer-1'];
  assert.deepEqual(selected.command.slice(3),['steer-minimax','MiniMax-New.1','{cwd}','{prompt}']);
  assert.equal(amendAgent(original,{...patch,commandRef:'policy:minimax'}).agents['steer-1'].command[4],'-');
  assert.throws(() => amendAgent(original,{...patch,commandRef:'policy:other'}),/AGENT_POLICY_UNAVAILABLE/);
});
