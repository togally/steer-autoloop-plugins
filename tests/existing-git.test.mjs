import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess,{execFileSync} from 'node:child_process';
import {existsSync,linkSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {gitCommand} from '../steer-engine-management/github-account.mjs';
import {dir,manifest} from '../steer-engine-management/lab/files.mjs';
import {checkoutBase,commitCandidate} from '../steer-engine-management/lab/existing-git.mjs';

// 只替身化网络传输。在断网环境中使用真实 git 的对象、索引、提交及引用操作，不碰本机项目和凭据。
function setup(t,extra=[],method='gh'){
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'Steer 基准 ')));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const gitDir=join(root,'isolated.git'),destination=join(root,'work'),seed=dir(join(root,'source.git'));
  function run(where,args,input){
    const {program,args:argv,env}=gitCommand(['-c','user.name=Test','-c','user.email=test@local.invalid',...args],{localSource:true});
    return execFileSync(program,argv,{cwd:where,env:{...env,GIT_DIR:where},input,windowsHide:true,stdio:'pipe'});
  }
  const source=(...args)=>run(seed,args).toString().trim();
  source('init','--bare','--quiet','--template=','--initial-branch=develop');
  const binary=Buffer.from([0,238,0,255,13,10,128]);
  const files=[['.gitignore','dist/\n'],['.github/workflows/test.yml','immutable'],['src/secret.key','private'],
    ['dist/saved.txt','保留'],['demo/命令.sh','old\n','100755'],['删除.txt','要删除'],['图标.png',binary],...extra];
  const rows=files.map(([name,content,mode='100644'])=>{
    const id=mode==='160000'?'1'.repeat(40):run(seed,['hash-object','-w','--stdin'],content).toString().trim();
    return mode+' '+id+'\t'+name+'\0';
  }).join('');
  run(seed,['update-index','-z','--index-info'],Buffer.from(rows));
  const base=source('commit-tree',source('write-tree'),'-m','initial');
  source('update-ref','refs/heads/develop',base);
  const raw=childProcess.execFile,requests=[];
  t.mock.method(childProcess,'execFile',(program,args,options,done)=>{
    const url='https://github.com/team/demo.git';
    assert.equal(options.env.GIT_DIR,gitDir);
    assert.equal(options.cwd,gitDir);
    assert.equal(options.env.GIT_TERMINAL_PROMPT,'0');
    assert.equal(options.env.GIT_ALLOW_PROTOCOL,'https');
    assert.equal(options.env.GIT_CONFIG_NOSYSTEM,'1');
    assert.ok(args.includes('core.hooksPath=/dev/null'));
    assert.ok(args.includes('http.followRedirects=false'));
    assert.ok(!args.includes('push'));
    if(args.includes('fetch')){
      if(method==='manager'){
        assert.equal(options.env.GCM_INTERACTIVE,'never');
        assert.ok(args.some(a=>/^credential[.]helper=manager(?:-core)?$/.test(a)));
        assert.ok(!args.some(x=>x.includes('gh auth git-credential')));
      }else assert.ok(args.includes('credential.helper=!gh auth git-credential'));
      assert.deepEqual(args.slice(-2),[url,'refs/heads/develop']);
      requests.push(url);
      args=args.map(arg=>arg===url?seed:arg);
    }
    return raw(program,args,{...options,env:{...options.env,GIT_ALLOW_PROTOCOL:'file'}},done);
  });
  const info={repository:'team/demo',branch:'develop',base,gitDir,destination};
  return {info,requests,binary,git:(...args)=>run(gitDir,args).toString().trim(),
    file:name=>join(destination,name),commit:(files=manifest(destination))=>commitCandidate({...info,files})};
}

test('已有仓库检出与幂等提交保留二进制、执行位和未交给模型的文件，不把隐藏变更带入提交',async t=>{
  const {info,requests,binary,git,file,commit}=setup(t);
  await checkoutBase(info);
  assert.equal(requests.length,1);
  assert.equal(existsSync(file('.git')),false);
  assert.equal(existsSync(file('src/secret.key')),false);
  assert.deepEqual(readFileSync(file('图标.png')),binary);
  assert.equal(readFileSync(file('.gitignore'),'utf8'),'dist/\n');
  await checkoutBase(info);
  assert.deepEqual(await commit(),{head:info.base,changed:false});
  const changed=Buffer.from([65,66,0,255,13,10]);
  writeFileSync(file('图标.png'),changed);
  writeFileSync(file('demo/命令.sh'),'new\n');
  writeFileSync(file('说明.md'),'中文');
  writeFileSync(file('.extra'),'不应提交');
  rmSync(file('删除.txt'));
  await assert.rejects(checkoutBase(info),/不能覆盖/);
  const candidate=await commit();
  assert.equal(candidate.changed,true);
  assert.equal(git('rev-parse','refs/heads/codex/worker-candidate'),candidate.head);
  assert.equal(git('rev-parse','HEAD^'),info.base);
  assert.equal(git('rev-parse','refs/steer/base'),info.base);
  assert.equal(git('show','HEAD:说明.md'),'中文');
  assert.equal(git('show','HEAD:demo/命令.sh'),'new');
  assert.match(git('ls-tree','HEAD','demo/命令.sh'),/^100755 /);
  for(const name of ['.gitignore','.github/workflows/test.yml','src/secret.key','dist/saved.txt'])
    assert.equal(git('rev-parse','HEAD:'+name),git('rev-parse',info.base+':'+name));
  assert.equal(git('ls-tree','HEAD','.extra','删除.txt'),'');
  assert.deepEqual(await commit(),candidate);
  writeFileSync(file('说明.md'),'第二版');
  const revised=await commit();
  assert.notEqual(revised.head,candidate.head);
  assert.equal(git('rev-parse',revised.head+'^'),info.base);
});

test('远端基准变化、复用不同任务、非法仓名及越界路径均拒绝，不能覆盖占用中的工作目录',async t=>{
  const {info,requests,file}=setup(t);
  for(const patch of [{branch:'../test'},{branch:'dev..main'},{branch:'dev/.git'},{branch:'-flag'},
    {repository:'host/../foo'},{repository:'https://other.host/team/repo'},{repository:'team/.'},
    {base:'A'.repeat(40)},{base:'HEAD'},{base:'0'.repeat(40)},{method:'ssh'},{method:'!custom'},
    {gitDir:join(info.destination,'private.git')},{destination:info.gitDir}]){
    await assert.rejects(checkoutBase({...info,...patch}));
  }
  const abort=new AbortController();
  abort.abort();
  await assert.rejects(checkoutBase({...info,signal:abort.signal}),{name:'AbortError'});
  assert.equal(requests.length,0);
  await assert.rejects(checkoutBase({...info,base:'b'.repeat(40)}),/远端分支已变化/);
  assert.equal(existsSync(file('图标.png')),false);
  await assert.rejects(checkoutBase(info),/身份或基准发生变化/);
  writeFileSync(file('in-progress.txt'),'保留');
  await assert.rejects(checkoutBase({...info,gitDir:info.gitDir+'2'}),/空工作区/);
  assert.equal(readFileSync(file('in-progress.txt'),'utf8'),'保留');
});

test('可显式绑定 Git Credential Manager，续办时拒绝切换凭据助手',async t=>{
  const {info,requests,commit}=setup(t,[],'manager');
  await checkoutBase({...info,method:'manager'});
  assert.deepEqual(await commit(),{head:info.base,changed:false});
  await assert.rejects(checkoutBase(info),/登录方式/);
  assert.equal(requests.length,1);
});

test('拒绝过期清单、隐藏路径、未验收文件、重复条目和硬链接，配置受污染时拒绝发起网络请求',async t=>{
  const {info,requests,file,commit}=setup(t);
  await checkoutBase(info);
  const all=manifest(info.destination);
  for(const files of [all.slice(1),[...all,all[0]],[...all,{...all[0],name:'.extra'}],
    [{...all[0],name:'../file'},...all.slice(1)],[{...all[0],size:0},...all.slice(1)]])
    await assert.rejects(commit(files));
  writeFileSync(file('demo/命令.sh'),'bad\n');
  await assert.rejects(commit(all),/清单不符/);
  writeFileSync(file('.gitignore'),'*.js');
  await assert.rejects(commit(),/gitignore/);
  writeFileSync(file('.gitignore'),'dist/\n');
  linkSync(file('图标.png'),file('linked'));
  await assert.rejects(commit(all),/不是独立/);
  writeFileSync(join(info.gitDir,'config'),'[url "file:///fake"]\n insteadOf = https://github.com/\n');
  await assert.rejects(checkoutBase(info),/身份或基准发生变化/);
  assert.equal(requests.length,1);
});

for(const [kind,extra,why] of [
  ['符号链接',[['link','../../outside','120000']],/链接/],
  ['子模块',[['linked','', '160000']],/子模块/],
  ['跨系统同名文件',[['README','original'],['readme','override']],/路径冲突/],
  ['保留设备名',[['src/AUX.txt','device']],/路径无效/]
])test('落盘前拒绝'+kind,async t=>{
  const {info,file}=setup(t,extra);
  await assert.rejects(checkoutBase(info),why);
  assert.equal(existsSync(file('图标.png')),false);
});
