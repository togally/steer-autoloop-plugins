import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,cpSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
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
});
