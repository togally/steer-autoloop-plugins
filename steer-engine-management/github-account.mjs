// 只保存接单系统账号的登录名和传输方式，密钥由 gh 凭据库或 OpenSSH 管理。
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join,win32} from 'node:path';
import {accessSync,constants,lstatSync,readFileSync,realpathSync,writeFileSync,renameSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {trustedPath} from './private-path.mjs';
import {windowsPath} from './windows-worker.mjs';

const run=promisify(execFile);
const windows=process.platform==='win32';
const valid=/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
export const sshOptions=['-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8'];

// 系统登录任务可能没有 HOME。只给可信进程必要的用户目录和系统路径，不继承令牌、代理指令或 Git 配置。
export function windowsGithubEnvironment(env){
  const system=env.SystemRoot||'C:\\Windows';
  const dirs=(env.PATH||env.Path||'').split(';').map(dir=>dir.replace(/^"([^"]+)"$/,'$1'))
    .filter(dir=>/^[a-z]:[\\/]/i.test(dir)&&windowsPath(dir));
  const result={PATH:dirs.join(';'),SystemRoot:system,WINDIR:system,HOME:env.USERPROFILE,USERPROFILE:env.USERPROFILE,
    NoDefaultCurrentDirectoryInExePath:'1',ComSpec:win32.join(system,'System32','cmd.exe')};
  // Windows OpenSSH 需要 ProgramData 定位系统配置。缺少该变量时 ssh -G 也会退出 255。
  for(const key of ['ProgramData','APPDATA','LOCALAPPDATA','TEMP','TMP','GH_CONFIG_DIR']){
    if(env[key]&&/^[a-z]:[\\/]/i.test(env[key])&&windowsPath(env[key]))result[key]=env[key];
  }
  return result;
}

export function githubEnvironment() {
  const {PATH,HOME,TMPDIR,GH_CONFIG_DIR,XDG_CONFIG_HOME,SSH_AUTH_SOCK}=process.env;
  return {...(windows?windowsGithubEnvironment(process.env):{PATH,HOME,TMPDIR,GH_CONFIG_DIR,XDG_CONFIG_HOME,SSH_AUTH_SOCK}),
    GH_HOST:'github.com',GH_PROMPT_DISABLED:'1',GH_NO_UPDATE_NOTIFIER:'1',GH_NO_EXTENSION_UPDATE_NOTIFIER:'1'};
}

// Windows 只在登录任务的绝对 PATH 中找原生程序，避免在检出目录搜索同名命令或执行 .cmd 文件。
function program(name,env){
  if(!windows)return name;
  for(const dir of env.PATH.split(';').filter(Boolean)){
    const file=join(dir,name+'.exe');
    try{
      if(lstatSync(file).isFile())return realpathSync.native(file);
    }catch{ /* 继续查找下一个已安装目录 */ }
  }
  throw Error('请安装 '+name+'.exe 并重启 Worker');
}

export function gh(args,options={}){
  const env=githubEnvironment();
  return run(program('gh',env),args,{...options,env,cwd:env.HOME,windowsHide:true});
}

// 只有已核对地址的整单仓库可在 Windows 使用 OpenSSH。保留原有 GitHub 身份绑定的限制。
// SSH 程序和参数均来自本机。项目不能提供命令、私钥位置、凭据助手或主机校验选项。
function registeredSsh(env){
  let ssh='ssh';
  if(windows){
    const path=program('ssh',env);
    if(!windowsPath(path)||!/^[a-z]:/i.test(path))throw Error('请安装本机 OpenSSH 客户端');
    // Git for Windows 使用 sh 解析 GIT_SSH_COMMAND。
    ssh="'"+path.replaceAll('\\','/').replaceAll("'","'\\''")+"'";
  }
  return [ssh,...sshOptions,'-o','PreferredAuthentications=publickey','-o','ForwardAgent=no',
    '-o','ClearAllForwardings=yes','-o','PermitLocalCommand=no','-o','UpdateHostKeys=no'].join(' ');
}

// Mac 和 Linux 旧版 Git Credential Manager 的程序名带 -core。只选择本机已有的一种，
// 不串联多个助手，避免把同一个密码转给其他程序。
function managerName(env){
  if(windows)return 'manager';
  const dirs=(env.PATH||'').split(':').filter(dir=>dir.startsWith('/'));
  const installed=name=>dirs.some(dir=>{
    try{accessSync(join(dir,'git-credential-'+name),constants.X_OK);return true;}
    catch{return false;}
  });
  return !installed('manager')&&installed('manager-core')?'manager-core':'manager';
}

export function gitCommand(args,{method='gh',localSource=false,registered=false}={}){
  const env={...githubEnvironment(),GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
    GIT_ALLOW_PROTOCOL:localSource?'file':method==='ssh'?'ssh':'https',LC_ALL:'C'};
  if(registered){
    if(!windows)env.PATH=(env.PATH||'').split(':').filter(dir=>dir.startsWith('/')).join(':');
    if(method!=='gh')delete env.GH_CONFIG_DIR;
    if(method!=='ssh')delete env.SSH_AUTH_SOCK;
  }
  if(registered&&method==='ssh'){
    env.GIT_SSH_COMMAND=registeredSsh(env);
    env.GIT_SSH_VARIANT='ssh';
  }else if(!windows)env.GIT_SSH_COMMAND=['ssh',...sshOptions].join(' ');
  else if(method==='ssh')throw Error('Windows 交付需要已绑定的 GitHub CLI');
  const flags=['-c','core.hooksPath=/dev/null','-c','credential.helper=','-c','http.followRedirects=false'];
  if(windows){
    flags.push('-c','core.autocrlf=false','-c','core.eol=lf','-c','core.protectNTFS=true',
      '-c','core.longpaths=true','-c','core.symlinks=false','-c','http.sslBackend=schannel');
  }
  if(!localSource&&method==='gh')flags.push('-c','credential.helper=!gh auth git-credential');
  // 已有仓任务可显式选用系统的 Git Credential Manager，只接受已登录的非交互会话。
  if(!localSource&&method==='manager'){
    env.GCM_INTERACTIVE='never';
    flags.push('-c','credential.interactive=false','-c','credential.helper='+(registered?managerName(env):'manager'));
  }
  return {program:program('git',env),args:[...flags,...args],env};
}

async function login(method) {
  const options={timeout:10000,maxBuffer:4096};
  if (method==='ssh') {
    try { await run('ssh',[...sshOptions,'-T','git@github.com'],{...options,env:githubEnvironment(),cwd:process.env.HOME}); }
    catch (err) {
      // GitHub 验证成功也没有交互 shell。
      if (err.code===1) return /Hi ([a-zA-Z0-9-]+)! You've successfully authenticated/.exec(err.stderr)?.[1];
    }
    return;
  }
  const {stdout}=await gh(['api','--hostname','github.com','user','--jq','.login'],options);
  return stdout.trim();
}

const pathFor=home=>join(home,'steer-node','github-account.json');
export async function githubAccount(home,setup) {
  let method=setup||'gh',expected;
  // 旧版 Windows 只登记了普通 Worker。升级不会自动把当前系统 gh 账号用作交付身份。
  if(windows&&!home)return null;
  if (!setup && home) {
    try {
      const path=pathFor(home);
      if(windows){
        const file=lstatSync(path);
        if(!file.isFile()||file.nlink!==1||file.size>1024||!trustedPath(path,file))return null;
      }
      const profile=JSON.parse(readFileSync(path,'utf8'));
      method=profile.method;
      expected=profile.login;
      if (!valid.test(expected||'')) return null;
    } catch (error) { if (windows||error.code!=='ENOENT') return null; }
  }
  if (!['gh','ssh'].includes(method)||windows&&method!=='gh') return null;
  const name=await login(method).catch(()=>null);
  if (!name || !valid.test(name) || expected && name!==expected) return null;
  const result={method,login:name};
  if (setup) {
    const path=pathFor(home),temp=path+'.'+randomUUID();
    if(windows){
      const parent=join(home,'steer-node');
      if(!trustedPath(parent,lstatSync(parent)))return null;
      program('git',githubEnvironment());
    }
    writeFileSync(temp,JSON.stringify(result),{mode:0o600,flag:'wx'});
    renameSync(temp,path);
  }
  return result;
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const identity=await githubAccount(process.argv[2],process.argv[3]);
  if (!identity) {
    console.error(windows?'未确认 GitHub 身份。请检查 Git for Windows、gh 登录和 Worker 账号绑定。':
      '未确认 GitHub 身份。请在 Worker 的运行账号下检查 gh 登录或 SSH 密钥及已信任主机。');
    process.exitCode=1;
  } else console.log('GitHub · '+identity.login+' · '+identity.method);
}
