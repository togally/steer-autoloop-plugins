import {execFileSync} from 'node:child_process';
import {lstatSync,mkdirSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {aclEnvironment,trustedPath} from '../private-path.mjs';
import {plainDirectory} from '../windows-worker.mjs';

const windows=process.platform==='win32';
export function privateDir(path){
  const made=mkdirSync(path,{mode:0o700,recursive:true});
  const stat=lstatSync(path);
  if(!stat.isDirectory()||realpathSync.native(path)!==path||(windows&&!plainDirectory(path)))
    throw Error('请使用本人电脑上的本地普通目录，不使用共享、联接或映射目录。');
  if(windows&&made){
    const system=process.env.SystemRoot||'C:\\Windows';
    const rules=[
      "$ErrorActionPreference='Stop'",
      '$p=$env:LAB_NEW_PRIVATE_DIR',
      '$user=[Security.Principal.WindowsIdentity]::GetCurrent().User',
      'if ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }',
      '$acl=[IO.Directory]::GetAccessControl($p)',
      '$owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value',
      "if ($owner -ne $user.Value -and ($owner -ne 'S-1-5-32-544' -or $owner -ne [Security.Principal.WindowsIdentity]::GetCurrent().Owner.Value)) { exit 2 }",
      '$acl.SetOwner($user)',
      '$acl.SetAccessRuleProtection($true,$false)',
      "$rule=[Security.AccessControl.FileSystemAccessRule]::new($user,'FullControl','ContainerInherit,ObjectInherit','None','Allow')",
      '$acl.AddAccessRule($rule)',
      '[IO.Directory]::SetAccessControl($p,$acl)',
    ].join('\r\n');
    try{
      execFileSync(join(system,'System32','WindowsPowerShell','v1.0','powershell.exe'),
        ['-NoLogo','-NoProfile','-NonInteractive','-Command',rules],
        {cwd:system,env:{...aclEnvironment(system),LAB_NEW_PRIVATE_DIR:path},stdio:'ignore',timeout:10000,windowsHide:true});
    }catch{throw Error('无法设置新目录的私有权限。请用普通用户运行，保留系统安全策略。');}
  }
  if(!trustedPath(path,lstatSync(path))) throw Error('目录权限未通过核验。请使用本人专用的新目录。');
}
