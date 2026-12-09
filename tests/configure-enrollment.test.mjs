import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('交互登记向首次接入传空参数，旧节点仍使用 adopt 参数',t=>{
  const home = mkdtempSync(join(tmpdir(),'steer-configure-enrollment-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const plugin=join(home,'plugins','steer-engine-management');
  const binaries=join(home,'bin');
  const trace=join(home,'node-invocations');
  mkdirSync(plugin,{recursive:true});
  mkdirSync(binaries);
  mkdirSync(join(home,'steer-node'));
  copyFileSync(new URL('../steer-engine-management/configure.sh',import.meta.url),join(plugin,'configure.sh'));
  writeFileSync(join(plugin,'channel.ts'),'');
  writeFileSync(join(home,'config.json'),'{}');
  writeFileSync(join(binaries,'node'),`#!/bin/sh
case "$1:$2" in
  -e:*'.mqtt ? 0 : 1)'*) exit 1 ;;
  enroll.mjs:*|activate.mjs:*) printf '%s\\n' "$*" >> "$STEER_TEST_TRACE" ;;
esac
`,{mode:0o700});
  function configure() {
    const terminal=['-c','import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))',
      '/bin/bash','configure.sh','register'];
    const result=spawnSync('python3',terminal,{cwd:plugin,encoding:'utf8',input:'',timeout:10000,
      env:{...process.env,AGENT_AUTOLOOP_HOME:home,PATH:binaries+':'+process.env.PATH,STEER_TEST_TRACE:trace}});
    assert.equal(result.status,0,result.error?.message ?? result.stdout+result.stderr);
  }
  configure();
  assert.equal(readFileSync(trace,'utf8'),'enroll.mjs\nactivate.mjs\n');
  writeFileSync(join(home,'steer-node','identity.json'),'{}');
  configure();
  assert.equal(readFileSync(trace,'utf8'),'enroll.mjs\nactivate.mjs\nenroll.mjs --adopt\nactivate.mjs\n');
});
