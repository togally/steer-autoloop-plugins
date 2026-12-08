import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,copyFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

for (const outcome of ['success','enrollment-error','activation-error','empty-input']) {
  test('原实例切换 '+outcome, t => {
    const home = mkdtempSync(join(tmpdir(),'steer-in-place-'));
    t.after(()=>rmSync(home,{recursive:true,force:true}));
    const adapter = join(home,'plugin');
    mkdirSync(adapter);
    mkdirSync(join(home,'app/host'),{recursive:true});
    mkdirSync(join(home,'steer-node'));
    const state = join(home,'steer-node/identity.json');
    writeFileSync(state,JSON.stringify({engineId:'1'}));
    writeFileSync(join(home,'config.json'),'{"port":1234}');
    writeFileSync(join(home,'rules.json'),'{"rules":[{"name":"local"},{"name":"old"}]}');
    writeFileSync(join(home,'steer-node/release-state.json'),'{"names":["old"]}');
    writeFileSync(join(home,'hub.db'),'original');
    writeFileSync(join(home,'app/host/service.ts'),`
      import {appendFileSync} from 'node:fs';
      export function removeService(){appendFileSync(process.env.TRACE,'stop\\n')}
      export function stopUp(){}
      export function runningUp(){return false}
      export function serviceRunning(){return false}
    `);
    copyFileSync(new URL('../steer-engine-management/switch-profile.mjs',import.meta.url),join(adapter,'switch-profile.mjs'));
    copyFileSync(new URL('../steer-engine-management/code-input.mjs',import.meta.url),join(adapter,'code-input.mjs'));
    writeFileSync(join(adapter,'enroll.mjs'),`
      import {writeFileSync} from 'node:fs';
      if(process.env.OUTCOME==='enrollment-error') process.exit(1);
      writeFileSync(process.env.STATE,'{"engineId":"2"}');
    `);
    writeFileSync(join(adapter,'activate.mjs'),`
      import {readFileSync,appendFileSync} from 'node:fs';
      const id=JSON.parse(readFileSync(process.env.STATE)).engineId;
      appendFileSync(process.env.TRACE,'start '+id+'\\n');
      if(process.env.OUTCOME==='activation-error' && id==='2') process.exit(1);
    `);
    const trace = join(home,'trace');
    const result = spawnSync(process.execPath,[join(adapter,'switch-profile.mjs')],{encoding:'utf8',input:outcome==='empty-input'?'':'fixture-code',
      env:{...process.env,AGENT_AUTOLOOP_HOME:home,STATE:state,TRACE:trace,OUTCOME:outcome}});
    const success = outcome==='success';
    assert.equal(result.status,success?0:1,result.stderr);
    assert.equal(JSON.parse(readFileSync(state)).engineId,success?'2':'1');
    if (outcome === 'empty-input') {
      assert.equal(existsSync(trace),false);
      assert.equal(existsSync(join(home,'.steer-switch')),false);
      return;
    }
    const actions = readFileSync(trace,'utf8').trim().split('\n');
    assert.equal(actions[0],'stop');
    assert.equal(actions.at(-1),success?'start 2':'start 1');
    assert.deepEqual(JSON.parse(readFileSync(join(home,'rules.json'))).rules.map(r=>r.name),success?['local']:['local','old']);
    assert.equal(readFileSync(join(home,'hub.db'),'utf8'),'original');
    assert.equal(existsSync(join(home,'.steer-switch')),false);
  });
}
