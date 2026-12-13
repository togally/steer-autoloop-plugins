// 只保存接单系统账号的登录名和传输方式，密钥由 gh 凭据库或 OpenSSH 管理。
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {readFileSync,writeFileSync,renameSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
const run=promisify(execFile);
const valid=/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
export const sshOptions=['-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8'];

export function githubEnvironment() {
  const {PATH,HOME,TMPDIR,GH_CONFIG_DIR,XDG_CONFIG_HOME,SSH_AUTH_SOCK}=process.env;
  return {PATH,HOME,TMPDIR,GH_CONFIG_DIR,XDG_CONFIG_HOME,SSH_AUTH_SOCK,GH_HOST:'github.com',
    GH_PROMPT_DISABLED:'1',GH_NO_UPDATE_NOTIFIER:'1',GH_NO_EXTENSION_UPDATE_NOTIFIER:'1'};
}

async function login(method) {
  const options={env:githubEnvironment(),cwd:process.env.HOME,timeout:10000,maxBuffer:4096};
  if (method==='ssh') {
    try { await run('ssh',[...sshOptions,'-T','git@github.com'],options); }
    catch (err) {
      // GitHub 验证成功也没有交互 shell。
      if (err.code===1) return /Hi ([a-zA-Z0-9-]+)! You've successfully authenticated/.exec(err.stderr)?.[1];
    }
    return;
  }
  const {stdout}=await run('gh',['api','--hostname','github.com','user','--jq','.login'],options);
  return stdout.trim();
}

const pathFor=home=>join(home,'steer-node','github-account.json');
export async function githubAccount(home,setup) {
  let method=setup||'gh',expected;
  if (!setup && home) {
    try {
      const profile=JSON.parse(readFileSync(pathFor(home),'utf8'));
      method=profile.method;
      expected=profile.login;
      if (!valid.test(expected||'')) return null;
    } catch (error) { if (error.code!=='ENOENT') return null; }
  }
  if (!['gh','ssh'].includes(method)) return null;
  const name=await login(method).catch(()=>null);
  if (!name || !valid.test(name) || expected && name!==expected) return null;
  const result={method,login:name};
  if (setup) {
    const path=pathFor(home),temp=path+'.'+randomUUID();
    writeFileSync(temp,JSON.stringify(result),{mode:0o600,flag:'wx'});
    renameSync(temp,path);
  }
  return result;
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const identity=await githubAccount(process.argv[2],process.argv[3]);
  if (!identity) {
    console.error('未确认 GitHub 身份。请在 Worker 的运行账号下检查 gh 登录或 SSH 密钥及已信任主机。');
    process.exitCode=1;
  } else console.log('GitHub · '+identity.login+' · '+identity.method);
}
