// 节点私有回执、审批和草稿由发起 Worker 的账户持有。Windows 上 uid 和组权限均不代表真实的访问控制。
import {execFileSync} from 'node:child_process';
import {lstatSync,realpathSync} from 'node:fs';
import {win32} from 'node:path';
import {windowsPath} from './windows-worker.mjs';

// 仅供固定的本机 ACL 检查器使用。PowerShell 需要系统与用户目录才能正常初始化，不继承业务密钥。
export function aclEnvironment(system){
  const env={SystemRoot:system,WINDIR:system,PATH:win32.join(system,'System32')+';'+system};
  for(const k of ['USERPROFILE','TEMP','TMP','APPDATA','LOCALAPPDATA','ProgramData','ProgramFiles','SystemDrive'])
    if(process.env[k])env[k]=process.env[k];
  return env;
}
const checkAcl=Buffer.from(`
$ErrorActionPreference = 'Stop'
$p = [Environment]::GetEnvironmentVariable('STEER_ACL_PATH')
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$sid = [Security.Principal.SecurityIdentifier]
$trusted = @($user,'S-1-5-18','S-1-5-32-544')
$attr = [IO.File]::GetAttributes($p)
if ($attr -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
if ($attr -band [IO.FileAttributes]::Directory) {
  $acl = [IO.Directory]::GetAccessControl($p)
} else {
  $acl = [IO.File]::GetAccessControl($p)
}
$owner = $acl.GetOwner($sid).Value
# 提权的 CI 令牌默认可能以本机管理员组为所有者，只承认当前令牌本身的默认所有者。
if ($owner -ne $user -and ($owner -ne 'S-1-5-32-544' -or $owner -ne [Security.Principal.WindowsIdentity]::GetCurrent().Owner.Value)) { exit 2 }
# 空 DACL 与缺失 DACL 意义不同，缺失时拒绝。仅限可信账户写入、删除或修改权限。
$desc = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
if ($null -eq $desc.DiscretionaryAcl) { exit 3 }
foreach ($ace in $desc.DiscretionaryAcl) {
  if ($ace.AceType -eq 'AccessDenied') { continue }
  if ($ace.AceType -ne 'AccessAllowed') { exit 4 }
  if ($trusted -contains $ace.SecurityIdentifier.Value) { continue }
  if ($env:STEER_ACL_READ -ne '1' -or ($ace.AccessMask -band (-bnot 0x1200a9))) { exit 5 }
}
while ($p) {
  if ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) { exit 6 }
  $p = [IO.Path]::GetDirectoryName($p)
}
exit 0`,'utf16le').toString('base64');

export function trustedPath(path,stat,mask=0o077) {
  if(process.platform!=='win32')return stat.uid===process.getuid() && !(stat.mode&mask);
  try {
    if(!windowsPath(path)||!win32.isAbsolute(path)||realpathSync.native(path)!==path||
       stat.isSymbolicLink()||!(stat.isDirectory()||stat.isFile()&&stat.nlink===1)||
       (mask&0o200)&&(stat.mode&0o200))return false;
    const system=process.env.SystemRoot || 'C:\\Windows';
    const ps=win32.join(system,'System32','WindowsPowerShell','v1.0','powershell.exe');
    execFileSync(ps,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',checkAcl],{
      windowsHide:true,timeout:10000,stdio:'ignore',cwd:system,
      env:{...aclEnvironment(system),STEER_ACL_PATH:path,STEER_ACL_READ:mask===0o022?'1':'0'}
    });
    const after=lstatSync(path);
    return !after.isSymbolicLink()&&after.dev===stat.dev&&after.ino===stat.ino&&after.nlink===stat.nlink;
  } catch (e) {
    if(process.env.CI==='true')console.warn('Windows ACL check failed',e.status??e.code);
    return false;
  }
}
