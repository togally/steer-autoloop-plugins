import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('新节点激活失败保留原服务，重试成功后停用旧实例', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'steer-switch-'));
  t.after(() => rmSync(tmp, {recursive:true, force:true}));
  const root = join(tmp, 'original');
  const adapter = join(tmp, 'adapter');
  mkdirSync(join(root, 'app/bin'), {recursive:true});
  mkdirSync(join(root, 'plugins'));
  mkdirSync(adapter);
  writeFileSync(join(root, 'rules.json'), 'original');
  writeFileSync(join(root, 'app/bin/agent-autoloop.ts'), `
    const {writeFileSync} = require('node:fs');
    const home = process.env.AGENT_AUTOLOOP_HOME;
    if (process.argv[2] === 'init' && process.argv.includes('--no-service')) writeFileSync(home + '/config.json', '{}');
    else if (process.argv.slice(2).join(' ') === 'service remove') writeFileSync(home + '/stopped', '');
    else process.exit(2);
  `);
  copyFileSync(new URL('../steer-engine-management/switch-profile.mjs', import.meta.url), join(adapter, 'switch-profile.mjs'));
  writeFileSync(join(adapter, 'configure.sh'), 'exit "$ACTIVATION_STATUS"\n');
  function attempt(status) {
    return spawnSync(process.execPath, [join(adapter, 'switch-profile.mjs')], {encoding:'utf8',
      env:{...process.env, STEER_PROFILE_ROOT:root, AGENT_AUTOLOOP_HOME:root, ACTIVATION_STATUS:String(status)}});
  }
  assert.equal(attempt(1).status, 1);
  const pending = readFileSync(join(root, 'steer-node/pending-profile'), 'utf8');
  assert.equal(existsSync(join(root, 'stopped')), false);
  assert.equal(existsSync(join(root, 'steer-node/active-profile')), false);
  const retry = attempt(0);
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(readFileSync(join(root, 'steer-node/active-profile'), 'utf8'), pending);
  assert.equal(existsSync(join(root, 'stopped')), true);
  assert.equal(readFileSync(join(root, 'rules.json'), 'utf8'), 'original');
  assert.equal(existsSync(join(pending, 'rules.json')), false);
});
