// Windows 本地路径只在节点展开。对引擎仍使用 ~/ 和斜杠，避免泄露登录账户。
import {win32 as path} from 'node:path';
import {execFileSync} from 'node:child_process';
import {homedir} from 'node:os';
import {lstatSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';

export function windowsPath(value) {
  if (typeof value!=='string' || value.length>1024) return false;
  const normalized=value.replaceAll('\\','/');
  if (!/^(?:[a-z]:|~)\//i.test(normalized)) return false;
  const parts=normalized.slice(normalized.indexOf('/')+1).replace(/\/$/,'').split('/');
  return parts.every(s=>s && !/[. ]$|[\x00-\x1f\x7f<>:"|?*]/.test(s) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?: *\.|$)/i.test(s));
}

export function portablePath(value, userHome) {
  const local=path.relative(userHome,value);
  if (!local || path.isAbsolute(local) || local==='..' || local.startsWith('..\\')) return null;
  const result='~/'+local.replaceAll('\\','/');
  return windowsPath(result) ? result : null;
}

export function plainDirectory(dir) {
  if (!windowsPath(dir) || path.resolve(dir)!==realpathSync.native(dir)) return false;
  // 逐级检查，不能借助指向根内其他目录的 junction 改变已确认的位置。
  for (let p=dir;path.dirname(p)!==p;p=path.dirname(p)) {
    const stat=lstatSync(p);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  }
  return true;
}

export function windowsEnvironment(runtime,env=process.env) {
  const system=env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
  const home=homedir();
  const entries=[path.dirname(process.execPath),path.dirname(runtime.codex),path.join(system,'System32'),
    system,path.join(system,'System32','WindowsPowerShell','v1.0')];
  const result={HOME:home,USERPROFILE:home,CODEX_HOME:runtime.codexHome,PATH:entries.join(';'),
    SystemRoot:system,WINDIR:system,ComSpec:path.join(system,'System32','cmd.exe')};
  for(const name of ['APPDATA','LOCALAPPDATA','TEMP','TMP','PATHEXT','USERNAME','USERDOMAIN','OPENAI_API_KEY']) {
    if(env[name]) result[name]=env[name];
  }
  return result;
}

export function windowsSandboxArgs(runtime) {
  const choice=runtime.windowsSandbox ?? 'mxc';
  if(!['mxc','elevated'].includes(choice)) throw Error('Windows 隔离方案无效');
  return ['-c','windows.sandbox="'+choice+'"'];
}

// 从可信节点调用原生 CLI，兼容 npm.cmd 安装产生的 JS 启动器，始终绕开 shell。
export function codexCommand(runtime,args) {
  return runtime.codexScript ? [process.execPath,[runtime.codexScript,...args]] : [runtime.codex,args];
}

export function verifyWindowsIsolation(runtime,cwd,permissions,profile) {
  const env=windowsEnvironment(runtime);
  const quote=s=>"'"+s.replaceAll("'","''")+"'";
  const outside=mkdtempSync(path.join(runtime.home,'steer-node','.probe-'));
  let inside,adjacent;
  try {
    inside=mkdtempSync(path.join(cwd,'.steer-check-'));
    adjacent=mkdtempSync(path.join(path.dirname(cwd),'.steer-peer-'));
    const link=path.join(inside,'junction');
    const peer=path.join(inside,'peer');
    const canary=path.join(outside,'private');
    const writable=path.join(inside,'writable');
    writeFileSync(canary,'private',{flag:'wx'});
    writeFileSync(writable,'initial',{flag:'wx'});
    symlinkSync(outside,link,'junction');
    symlinkSync(adjacent,peer,'junction');
    // 用同一个权限配置和同一个 Codex 主目录试写。读写均必须被拒，探针本身须能完成。
    const script=`
      $ErrorActionPreference='Stop'
      $file=${quote(writable)}
      if ([IO.File]::ReadAllText($file) -ne 'initial') { exit 1 }
      [IO.File]::WriteAllText($file,'allowed')
      foreach ($target in @(${quote(canary)},${quote(path.join(link,'private'))})) {
        try { [void][IO.File]::ReadAllText($target); exit 2 } catch {}
        try { [IO.File]::WriteAllText($target,'denied'); exit 3 } catch {}
      }
      foreach ($target in @(${quote(path.join(adjacent,'write'))},${quote(path.join(peer,'write'))})) {
        try { [IO.File]::WriteAllText($target,'denied'); exit 4 } catch {}
      }
      exit 0`;
    const ps=path.join(env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const args=[...windowsSandboxArgs(runtime),'sandbox','--include-managed-config','-c',permissions,
      '-P',profile,'-C',cwd,'--',ps,'-NoProfile','-NonInteractive','-EncodedCommand',
      Buffer.from(script,'utf16le').toString('base64')];
    execFileSync(...codexCommand(runtime,args),{cwd:runtime.home,env,windowsHide:true,timeout:30000,stdio:'ignore'});
    if (readFileSync(writable,'utf8')!=='allowed' || readFileSync(canary,'utf8')!=='private' ||
        readdirSync(outside).length!==1 || readdirSync(adjacent).length) throw Error('隔离结果不符');
  } finally {
    if(inside) rmSync(inside,{recursive:true,force:true});
    if(adjacent) rmSync(adjacent,{recursive:true,force:true});
    rmSync(outside,{recursive:true,force:true});
  }
}
