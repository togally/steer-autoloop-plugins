import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync,execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdirSync,mkdtempSync,writeFileSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {checkRemote} from '../steer-engine-management/lab/check-remote.mjs';
import {checkoutBase,commitCandidate} from '../steer-engine-management/lab/existing-git.mjs';
import {stageCandidate,deliverPullRequest} from '../steer-engine-management/lab/existing-pr.mjs';
import {connectionHint,parseRemote,remoteFor,validateRepositories} from '../steer-engine-management/lab/existing-remote.mjs';
import {manifest} from '../steer-engine-management/lab/files.mjs';
import {gitCommand} from '../steer-engine-management/github-account.mjs';

const repository='codeup.aliyun.com/org/team/sub/demo';
const ssh='git@codeup.aliyun.com:org/team/sub/demo.git',https='https://'+repository+'.git';
const branch='dev/v1.2',row={kind:'code',path:repository,branch,cloneUrl:ssh};
const cases=[
  {repository,cloneUrl:ssh,method:'ssh'},
  {repository,cloneUrl:https,method:'manager'},
  {repository:'team/demo',cloneUrl:'git@github.com:team/demo.git',method:'ssh'},
  {repository:'team/demo',cloneUrl:'https://github.com/team/demo.git',method:'gh'}
];

test('按规范地址锁定主机、路径和凭据助手，兼容旧 GitHub 短名和常规 SSH 写法',()=>{
  assert.equal(remoteFor('team/.github').remote,'https://github.com/team/.github.git');
  assert.equal(remoteFor('team/demo',undefined,'manager').method,'manager');
  for(const {repository,cloneUrl,method} of cases){
    const parsed=parseRemote(cloneUrl);
    assert.deepEqual(parsed,{repository,cloneUrl});
    assert.equal(remoteFor(repository,cloneUrl).method,method);
    const url=cloneUrl.replace(/^git@([^:]+):/,'ssh://git@$1:22/');
    assert.deepEqual(parseRemote(url.replace(/\.git$/,'/')),parsed);
  }
  validateRepositories([row,{...row,kind:'docs',cloneUrl:https},{kind:'code',path:'org/demo',branch:'main'}]);
  const long='https://codeup.aliyun.com/team/';
  assert.equal(parseRemote(long+'x'.repeat(236-long.length)+'.git').cloneUrl.length,240);
  assert.throws(()=>parseRemote(long+'x'.repeat(237-long.length)));
});

test('主机伪装、路径穿越、认证信息、额外字段和跨仓替换在运行 Git 前拒绝',async()=>{
  for(const bad of ['http://github.com/team/demo','https://other.tld/team/demo','https://codeup.aliyun.com.evil/team/demo',
    'ssh://someone@github.com/org/demo','ssh://git@codeup.aliyun.com:80/org/demo','file:///etc/passwd',
    'https://alice:fake@codeup.aliyun.com/org/demo','git@codeup.aliyun.com:org/../../demo',
    'git@codeup.aliyun.com:org/.git/demo','git@codeup.aliyun.com:org/a.git/demo',
    'git@codeup.aliyun.com:org//demo','git@codeup.aliyun.com:org/%2e%2e/demo','org/demo/extra',
    ssh+'?token=demo',ssh+'#ref',ssh+';true',ssh+'\n',https+'\\demo',https+'@example.net/demo',
    '-c','--upload-pack=test','ext::cmd','git@github.com:codeup.aliyun.com/org/demo.git']){
    await assert.rejects(checkRemote(bad,branch),/无凭据/);
  }
  for(const patch of [{cloneUrl:undefined},{cloneUrl:null},{cloneUrl:'git@github.com:org/demo.git'},
    {cloneUrl:https+'?token=fake'},{path:'org/demo'},{privateKey:'fake'},{branch:'../main'},{kind:'other'}])
    assert.throws(()=>validateRepositories([{...row,...patch}]));
  assert.throws(()=>validateRepositories([row,{...row,cloneUrl:https}]));
  await assert.rejects(checkRemote(ssh,'-c'));
  await assert.rejects(checkRemote(https,branch,'ssh'));
  await assert.rejects(checkRemote(ssh,branch,'gh',AbortSignal.abort()),{name:'AbortError'});
  await assert.rejects(deliverPullRequest({repository,cloneUrl:ssh}),/云效/);
});

test('SSH 使用固定 OpenSSH 选项，过滤调用环境中的 Git 指令、凭据及危险选项',t=>{
  const saved={...process.env};
  t.after(()=>{process.env=saved;});
  for(const key of ['GH_TOKEN','GITHUB_TOKEN','GIT_SSH','GIT_SSH_COMMAND','GIT_CONFIG_COUNT','GIT_ASKPASS'])
    process.env[key]='fixture-unsafe';
  for(const {method,cloneUrl} of cases){
    const cmd=gitCommand(['ls-remote',cloneUrl],{method,registered:true});
    assert.equal(cmd.env.GIT_TERMINAL_PROMPT,'0');
    assert.equal(cmd.env.GIT_ALLOW_PROTOCOL,method==='ssh'?'ssh':'https');
    assert.equal(cmd.args.includes('credential.helper=!gh auth git-credential'),method==='gh');
    assert.equal(cmd.args.some(a=>/^credential[.]helper=manager(?:-core)?$/.test(a)),method==='manager');
    assert.ok(cmd.args.includes('http.followRedirects=false'));
    assert.doesNotMatch(JSON.stringify(cmd),/fixture-unsafe/);
    if(method==='ssh'){
      for(const flag of ['StrictHostKeyChecking=yes','BatchMode=yes','ForwardAgent=no','UpdateHostKeys=no'])
        assert.ok(cmd.env.GIT_SSH_COMMAND.includes(flag));
      assert.equal(cmd.env.GIT_SSH_VARIANT,'ssh');
    }
  }
});

// 在隔离 PATH 下用脚本拦截真实 Git 的网络参数。子进程只允许 file 协议，替换地址后仅访问本次创建的裸仓。
function fixture(t){
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'steer-codeup-')));
  const path=process.env.PATH;
  t.after(()=>{process.env.PATH=path;rmSync(root,{force:true,recursive:true});});
  const origin=join(root,'origin.git'),gitDir=join(root,'source.git'),destination=join(root,'work');
  const trace=join(root,'requests'),command=join(root,'git');
  mkdirSync(origin);
  const local=(args,input)=>execFileSync('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=test@local.invalid',
    '-c','core.hooksPath=/dev/null',...args],{cwd:origin,input,encoding:'utf8',stdio:'pipe',
      env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_ALLOW_PROTOCOL:''}}).trim();
  local(['init','--bare','--quiet','--template=','--initial-branch='+branch]);
  const file=local(['hash-object','-w','--stdin'],'before');
  const tree=local(['mktree'],'100644 blob '+file+'\tREADME.md\n');
  const base=local(['commit-tree',tree,'-m','base']);
  local(['update-ref','refs/heads/'+branch,base]);
  process.env.PATH=root+':'+path;
  const install=body=>writeFileSync(command,'#!/usr/bin/env node\n'+body,{mode:0o700});
  install(`
    const args=process.argv.slice(2),env=process.env;
    const url=args.find(a=>a.startsWith('git@')||a.startsWith('https://'));
    if(url)require('node:fs').appendFileSync(${JSON.stringify(trace)},JSON.stringify({args,url,
      protocol:env.GIT_ALLOW_PROTOCOL,ssh:env.GIT_SSH_COMMAND,interactive:env.GCM_INTERACTIVE})+'\\n');
    const result=require('node:child_process').spawnSync('/usr/bin/git',
      args.map(x=>x===url?${JSON.stringify(origin)}:x),{stdio:'inherit',env:{...env,GIT_ALLOW_PROTOCOL:'file'}});
    process.exit(result.status??1);
  `);
  return {gitDir,destination,base,branch,local,install,trace,taskId:randomUUID()};
}
const unix={skip:process.platform==='win32'&&'使用本机 /usr/bin/git 做隔离集成'};
for(const target of cases)test('本机 Git 只读自检、检出和任务分支回读 '+target.cloneUrl,unix,async t=>{
  const {gitDir,destination,base,local,trace,taskId}=fixture(t);
  const {cloneUrl,repository,method}=target;
  const options={repository,cloneUrl,branch,base,gitDir,destination,taskId};
  const result=await checkRemote(cloneUrl,branch);
  assert.equal(result.sha,base);
  assert.equal(result.protocol,method==='ssh'?'SSH':'HTTPS');
  assert.equal(readFileSync(trace,'utf8').trim().split('\n').length,1);
  assert.equal((await checkoutBase(options)).base,base);
  const path=join(destination,'README.md');
  assert.equal(readFileSync(path,'utf8'),'before');
  writeFileSync(path,'after');
  const {head}=await commitCandidate({...options,files:manifest(destination)});
  const other=cases.find(x=>x.repository===repository&&x.cloneUrl!==cloneUrl).cloneUrl;
  await assert.rejects(checkoutBase({...options,cloneUrl:other}),/仓库、登录方式/);
  await assert.rejects(stageCandidate({...options,cloneUrl:other,head}),/检出来源/);
  const staged=await stageCandidate({...options,head});
  assert.deepEqual(staged,{head,branch:'steer/task-'+taskId+'-'+head.slice(0,12)});
  assert.equal(local(['rev-parse','refs/heads/'+branch]),base);
  assert.equal(local(['rev-parse','refs/heads/'+staged.branch]),head);
  const requests=readFileSync(trace,'utf8').trim().split('\n').map(x=>JSON.parse(x));
  assert.deepEqual(requests.map(r=>r.args.find(a=>['ls-remote','fetch','push'].includes(a))),
    ['ls-remote','fetch','ls-remote','push','ls-remote']);
  for(const r of requests){
    assert.equal(r.url,cloneUrl);
    assert.equal(r.protocol,result.protocol.toLowerCase());
    assert.equal(r.args.includes('credential.helper=!gh auth git-credential'),method==='gh');
    if(method==='manager')assert.equal(r.interactive,'never');
    if(method==='ssh')assert.match(r.ssh,/StrictHostKeyChecking=yes/);
  }
});

test('只读自检隐藏进程报错，拒绝多余或不一致的远程回执',unix,async t=>{
  const {install}=fixture(t);
  install("console.error('token=fixture-unsafe');process.exit(128)");
  for(const [url,pattern] of [[ssh,/SSH/],[https,/Git Credential Manager/]]){
    const r=spawnSync(process.execPath,[join(import.meta.dirname,'../steer-engine-management/lab/check-remote.mjs'),
      url,branch],{encoding:'utf8',timeout:10000});
    assert.equal(r.status,1);
    assert.match(r.stderr,pattern);
    assert.doesNotMatch(r.stderr+r.stdout,/fixture-unsafe|token=/);
  }
  install("console.log('a'.repeat(40)+'\\trefs/heads/other')");
  await assert.rejects(checkRemote(ssh,branch),/SSH/);
  install("console.log(('a'.repeat(40)+'\\trefs/heads/dev/v1.2\\n').repeat(2))");
  await assert.rejects(checkRemote(https,branch),/HTTPS/);
  install('process.exit(2)');
  await assert.rejects(checkRemote(ssh,branch),/未找到该分支/);
});

test('大型工程只读参考可超过千个文件和单批容量，不改变可写候选的校验上限',unix,async t=>{
  const {gitDir,destination,local}=fixture(t);
  const file=local(['hash-object','-w','--stdin'],'source');
  const large=local(['hash-object','-w','--stdin'],Buffer.alloc(9*1024*1024,65));
  const small=Array.from({length:1100},(_,i)=>'100644 blob '+file+'\tfile'+i+'.txt\n');
  const tree=local(['mktree'],small.join('')+[1,2,3].map(i=>'100644 blob '+large+'\tfile'+i+'.bin\n').join(''));
  const base=local(['commit-tree',tree,'-m','large']);
  local(['update-ref','refs/heads/'+branch,base]);
  const options={...cases[0],branch,gitDir,destination,base};
  await assert.rejects(checkoutBase(options),/超出工作区限制/);
  await checkoutBase({...options,referenceOnly:true});
  assert.equal(readFileSync(join(destination,'file1099.txt'),'utf8'),'source');
  assert.equal(readFileSync(join(destination,'file3.bin')).length,9*1024*1024);
  assert.throws(()=>manifest(destination),/超过大小限制|文件太多/);
  await assert.rejects(commitCandidate({...options,files:[]}),/超出工作区限制/);
});

test('连接失败只提示诊断分类，不回显原始输出',()=>{
  for(const [method,stderr,label] of [
    ['manager','could not read Username','非交互凭据'],['ssh','Host key verification failed','主机校验'],
    ['gh','SSL certificate problem','证书'],['ssh','Connection timed out','网络']]){
    const hint=connectionHint(method,{stderr:stderr+' token=hidden'});
    assert.ok(hint.includes(label));
    assert.ok(!hint.includes('hidden'));
  }
});

test('正式主岗在立项前拿到已授权的 Codeup 源码、目录和版本，未暴露 Git 元数据',unix,async t=>{
  const {destination:home,taskId:id,base}=fixture(t);
  const {configureSource}=await import('../steer-engine-management/lab/project-source.mjs');
  const {dir,store}=await import('../steer-engine-management/lab/files.mjs');
  const {projectHooks}=await import('../steer-engine-management/lab/project.mjs');
  const {existingHooks}=await import('../steer-engine-management/lab/existing.mjs');
  const {existsSync}=await import('node:fs');
  const root=join(home,'tasks',id),cwd=dir(join(root,'work')),file=join(root,'task.json');
  const task={id,scope:'formal',messages:[{role:'user',text:'查看项目'}],threads:{},lead:'lead',
    assignment:{repositories:[row],projectId:randomUUID()},
    catalog:{revision:'1',roles:[{name:'lead',prompt:'了解项目',skills:[]}]}};
  store(join(home,'project.json'),{version:1,instructions:'准备项目说明'});
  store(file,task);
  configureSource('allow',file,'1');
  const hooks=existingHooks(home,projectHooks(home,{production:true}));
  const stop=new Error('测试在模型调用前结束');
  const invoke=async({prompt})=>{
    assert.equal(task.sourceSnapshots.length,1);
    const [receipt]=task.sourceSnapshots;
    assert.equal(receipt.base,base);
    assert.ok(prompt.includes(receipt.folder));
    assert.equal(readFileSync(join(cwd,receipt.folder,'README.md'),'utf8'),'before');
    assert.equal(existsSync(join(cwd,receipt.folder,'.git')),false);
    assert.deepEqual(manifest(cwd),[]);
    throw stop;
  };
  await assert.rejects(hooks.prepareProject({task,cwd,leadAccess:true,signal:new AbortController().signal,
    save(){},invoke}),e=>e===stop);
});
