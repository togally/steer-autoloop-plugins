import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {captureInputs,kickoffUnchanged} from '../steer-engine-management/branch-rounds.mjs';
import {checkWindowsIndex,checkedPins,git,planPush,remote,windowsGitPath} from '../steer-engine-management/development-github.mjs';
import {gitCommand,githubAccount,windowsGithubEnvironment} from '../steer-engine-management/github-account.mjs';

function fixture(t){
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),'Steer 回归 ')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('Windows GitHub 使用登录用户的配置，排除相对命令目录、令牌及外部 Git 指令',()=>{
  const env=windowsGithubEnvironment({
    Path:';"C:\\Program Files\\Git\\cmd";.;..;C:rel;\\\\remote\\share;C:\\开发\\CLI',
    USERPROFILE:'C:\\Users\\测试用户',APPDATA:'C:\\Users\\测试用户\\AppData\\Roaming',HOME:'other',
    GH_TOKEN:'secret',GITHUB_TOKEN:'secret',STEER_WORKER_CODE:'secret',OPENAI_API_KEY:'secret',
    GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'credential.helper',GIT_CONFIG_VALUE_0:'secret',
    GH_CONFIG_DIR:'..\\config',GIT_SSH_COMMAND:'secret',SSH_AUTH_SOCK:'secret'
  });
  assert.equal(env.PATH,'C:\\Program Files\\Git\\cmd;C:\\开发\\CLI');
  assert.equal(env.HOME,env.USERPROFILE);
  assert.equal(env.APPDATA,'C:\\Users\\测试用户\\AppData\\Roaming');
  assert.equal(env.GH_CONFIG_DIR,undefined);
  assert.equal(env.NoDefaultCurrentDirectoryInExePath,'1');
  assert.doesNotMatch(JSON.stringify(env),/secret|credential\.helper/);
});

test('Windows OpenSSH 保留本机 ProgramData，拒绝相对路径和共享路径',()=>{
  const ProgramData='C:\\ProgramData';
  assert.equal(windowsGithubEnvironment({ProgramData}).ProgramData,ProgramData);
  for(const path of ['..\\data','C:\\..\\data','\\\\remote\\share'])
    assert.equal(windowsGithubEnvironment({ProgramData:path}).ProgramData,undefined);
});

test('Windows 在受限 Git 环境中可以解析 OpenSSH 配置，无需联网',{skip:process.platform!=='win32'},()=>{
  const {env}=gitCommand(['ls-remote'],{registered:true,method:'ssh'});
  const ssh=join(env.SystemRoot,'System32','OpenSSH','ssh.exe');
  const result=spawnSync(ssh,['-G','-T','git@codeup.aliyun.com'],{env,encoding:'utf8',timeout:10000});
  assert.equal(result.status,0);
  assert.match(result.stdout,/^hostname codeup\.aliyun\.com\r?$/m);
});

test('受管仓库逐条检查 Windows 路径、NTFS 大小写冲突和文件类型',()=>{
  const entry=(path,mode='100644')=>mode+' '+'a'.repeat(40)+' 0\t'+path+'\0';
  for(const path of ['src/程序 帮助.ts','README.md','tests/.github/workflows/check.yml','test/(new).mjs']){
    assert.ok(windowsGitPath(path));
    checkWindowsIndex(entry(path,'100755'));
  }
  for(const path of ['','.', '..','/a','a/','a//b','a/../b','文档\\文件','C:foo','C:/file','LPT3.txt','PRN',
    'aux.md','AUX ./x','img/a.png:src','src/.GIT/config','git~1/config','LONGFI~2.JS','a./file','a /b','a\nb']){
    assert.equal(windowsGitPath(path),false,path);
    assert.throws(()=>checkWindowsIndex(entry(path)),/Windows/);
  }
  for(const index of [entry('Readme')+entry('README'),entry('a/a')+entry('A/b'),entry('x')+entry('X/y'),
    entry('s','120000'),entry('project','160000')])assert.throws(()=>checkWindowsIndex(index),/Windows/);
  checkWindowsIndex(entry('src/a')+entry('src/b'));
});

test('本机 Git 隔离检出、按交付清单提交、推送临时仓库和读回，不访问 GitHub',async t=>{
  const base=fixture(t);
  const temp=name=>{const p=join(base,name);mkdirSync(p,{recursive:true});return p;};
  const local={localSource:true,path:'test/native',kind:'code',branch:'develop',prefix:'code/test/native'};
  const task=randomUUID(),ref='refs/heads/steer/'+task+'/code';
  const src={...local,dir:temp('seed'),meta:temp('seed-git')};
  const bare=temp('remote.git');
  await git({...local,meta:bare},'init','--bare','--quiet','--template=');
  await git(src,'init','--quiet','--template=');
  writeFileSync(join(src.dir,'源文件.txt'),'old\n');
  await git(src,'add','--','源文件.txt');
  await git(src,'commit','--quiet','-m','seed');
  const head=await git(src,'rev-parse','HEAD');
  await git(src,'push',bare,head+':'+ref);
  const repo={...local,url:bare,ref,dir:temp('workspace/'+local.prefix),meta:temp('git-private'),before:head};
  const cmd=gitCommand(['status'],repo);
  assert.equal(cmd.env.GIT_ALLOW_PROTOCOL,'file');
  assert.equal(cmd.env.GIT_CONFIG_NOSYSTEM,'1');
  assert.equal(cmd.env.GIT_TERMINAL_PROMPT,'0');
  assert.equal(cmd.args.find(v=>v.includes('gh auth git-credential')),undefined);
  if(process.platform==='win32'){
    assert.match(cmd.program,/\\git\.exe$/i);
    for(const arg of ['core.autocrlf=false','core.protectNTFS=true','core.longpaths=true'])assert.ok(cmd.args.includes(arg));
  }
  await git(repo,'init','--quiet','--template=');
  await git(repo,'fetch','--no-tags',bare,ref);
  await git(repo,'update-ref','HEAD',head);
  await git(repo,'read-tree',head);
  checkWindowsIndex(await git(repo,'ls-files','--stage','-z'));
  await git(repo,'checkout-index','--all');
  assert.equal(existsSync(join(repo.dir,'.git')),false);
  assert.equal(readFileSync(join(repo.dir,'源文件.txt'),'utf8'),'old\n');
  const scope={task,input:{step:0},doc:temp('archive'),event:'11',repos:[repo]};
  const archive=temp('archive/11/'+local.prefix);
  const content='新的内容\n';
  const files=[{name:local.prefix+'/源文件.txt',content,sha256:createHash('sha256').update(content).digest('hex')}];
  for(const dir of [archive,repo.dir])writeFileSync(join(dir,'源文件.txt'),content);
  writeFileSync(join(repo.dir,'额外.txt'),'未列入清单');
  await assert.rejects(planPush(scope,files),/未列入清单/);
  assert.equal(await remote(repo),head);
  rmSync(join(repo.dir,'额外.txt'));
  const [[before,after]]=await planPush(scope,files);
  assert.equal(before,head);
  assert.notEqual(after,head);
  await git(repo,'push','--no-follow-tags','--force-with-lease='+ref+':'+head,bare,after+':'+ref);
  assert.equal(await remote(repo),after);
  assert.equal(await git(repo,'show',after+':源文件.txt'),content.trim());
});

test('只读检出和清理快照使用斜杠路径，拒绝联接目录和伪造分支记录',async t=>{
  const dir=fixture(t),cwd=join(dir,'workspace'),source=join(cwd,'src','nested');
  mkdirSync(source,{recursive:true});
  const file=join(source,'readme.md');
  writeFileSync(file,'before');
  const scope={cwd,input:{kickoff:true}};
  await captureInputs(scope);
  assert.deepEqual([...scope.originalFiles.keys()],['src/nested/readme.md']);
  assert.equal(await kickoffUnchanged(scope),true);
  writeFileSync(file,'after');
  assert.equal(await kickoffUnchanged(scope),false);
  writeFileSync(file,'before');
  const other=join(dir,'other');
  mkdirSync(other);
  symlinkSync(other,join(cwd,'link'),process.platform==='win32'?'junction':'dir');
  assert.equal(await kickoffUnchanged(scope),false);
  assert.throws(()=>checkedPins(dir,'../task'),/编号/);
  const task=randomUUID();
  const folder=join(dir,'steer-node','branch-pins');
  mkdirSync(folder,{recursive:true});
  mkdirSync(join(folder,task+'.json'));
  assert.throws(()=>checkedPins(dir,task),/不可信/);
});

test('原生 Windows 未绑定不可借用个人登录，禁止改用 SSH',{skip:process.platform!=='win32'},async t=>{
  const home=fixture(t);
  assert.equal(await githubAccount(home),null);
  assert.equal(await githubAccount(home,'ssh'),null);
  assert.throws(()=>gitCommand(['fetch'],{method:'ssh'}),/GitHub CLI/);
});
