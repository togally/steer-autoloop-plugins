// 在目标 Worker 上用当前账号实际执行最小请求。升级使用独立目录，已启动的任务继续用原版本。
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { codexArgs, codexEnvironment, launchSettings, verifyIsolation } from './worker-runtime.mjs';

const exec = promisify(execFile);
const marker = 'STEER_MODEL_OK';
const modelId = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
export const codexCheckResults = new Set([
  'OK', 'CODEX_MODEL_UNAVAILABLE', 'CODEX_UPGRADE_FAILED', 'CODEX_CHECK_UNAVAILABLE',
]);
const checking = new Map();

function codexUpgradeRoot(home) {
  return join(home,'steer-tools/codex-versions');
}

export function validCodexCheck({model, effort} = {}) {
  return (model === undefined || (typeof model === 'string' && modelId.test(model))) &&
    (effort === undefined || ['low','medium','high'].includes(effort));
}

function events(stdout = '') {
  return stdout.split('\n').flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

async function probe(runtime, {model, effort}, cwd) {
  const env = codexEnvironment(runtime);
  const args = codexArgs({model,effort},cwd,env,{ephemeral:true});
  const options = {cwd,env,timeout:20000,maxBuffer:256*1024};
  try {
    const child = exec(runtime.codex,args,options);
    child.child.stdin.on('error',()=>{});
    child.child.stdin.end('Reply with exactly STEER_MODEL_OK. Do not call any tools.');
    const {stdout} = await child;
    const result = events(stdout);
    return result.some(event => event.type === 'turn.completed') && result.some(event =>
      event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item.text?.trim() === marker)
      ? 'OK' : 'CODEX_CHECK_UNAVAILABLE';
  } catch (error) {
    const messages = events(error.stdout).filter(event => event.type === 'error' || event.type === 'turn.failed')
      .map(event => event.message || event.error?.message || '');
    if (messages.some(message => /requires a newer version of Codex/i.test(message))) return 'UPGRADE_REQUIRED';
    if (messages.some(message => /model_not_found|model_not_in_accessible_catalog|reasoning_effort.*(?:unsupported|not supported)/i.test(message))) {
      return 'CODEX_MODEL_UNAVAILABLE';
    }
    return 'CODEX_CHECK_UNAVAILABLE';
  }
}

async function run(home, selection) {
  const runtime = launchSettings(home);
  if (!runtime.codex) return 'CODEX_CHECK_UNAVAILABLE';
  const root = codexUpgradeRoot(home);
  mkdirSync(root,{recursive:true,mode:0o700});
  const cwd = realpathSync(mkdtempSync(join(root,'probe-')));
  try {
    const result = await probe(runtime,selection,cwd);
    if (result !== 'UPGRADE_REQUIRED') return result;
    const stage = mkdtempSync(join(root,'version-'));
    let installed = false;
    try {
      const {PATH,HOME,LANG} = codexEnvironment(runtime);
      await exec('npm',['install','--prefix',stage,'--omit=dev','--no-audit','--no-fund',
        '--ignore-scripts','--registry=https://registry.npmjs.org','@openai/codex@latest'],
        {env:{PATH,HOME,LANG},timeout:45000,maxBuffer:256*1024});
      const updated = {...runtime,codex:join(stage,'node_modules/.bin/codex')};
      const retried = await probe(updated,selection,cwd);
      if (retried !== 'OK') return retried === 'UPGRADE_REQUIRED' ? 'CODEX_UPGRADE_FAILED' : retried;
      verifyIsolation(updated,cwd);
      const pointer = join(stage,'selected');
      writeFileSync(pointer,updated.codex+'\n',{mode:0o600,flag:'wx'});
      renameSync(pointer,join(root,'current'));
      installed = true;
      return 'OK';
    } catch {
      return 'CODEX_UPGRADE_FAILED';
    } finally {
      if (!installed) rmSync(stage,{recursive:true,force:true});
    }
  } finally {
    rmSync(cwd,{recursive:true,force:true});
  }
}

export function checkWorkerCodex(home, selection) {
  if (!validCodexCheck(selection)) return Promise.resolve('CODEX_MODEL_UNAVAILABLE');
  if (checking.has(home)) return Promise.resolve('CODEX_CHECK_UNAVAILABLE');
  const pending = run(home,selection).catch(() => 'CODEX_CHECK_UNAVAILABLE').finally(() => checking.delete(home));
  checking.set(home,pending);
  return pending;
}
