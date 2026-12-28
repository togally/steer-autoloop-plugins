import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,
  rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

const cli=join(import.meta.dirname,'..','scripts','verify-existing.mjs');
const options={skip:process.platform==='win32'&&'Mac 端命令'};
const git=(cwd,...args)=>execFileSync('/usr/bin/git',['-c','user.name=Test','-c','user.email=local@test.invalid',
  '-c','core.hooksPath=/dev/null',...args],{cwd,encoding:'utf8',stdio:'pipe',
  env:{PATH:'/usr/bin:/bin',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_ALLOW_PROTOCOL:''}}).trim();

// 只生成临时本机对象。origin 是待核对的字符串，测试全程不访问 GitHub。
function fixture(t){
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'Steer Mac ')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const local=join(root,'local'),file=join(local,'RUN.json'),proof=join(local,'proof.json');
  mkdirSync(local,{mode:0o700});
  // CI 的共享 Node 安装可能允许组写入。只信任测试目录内独立的 0700 检查入口。
  const program=join(local,'run-check');
  writeFileSync(program,'#!/bin/sh\nexec node "$@"\n',{mode:0o700});
  const node=(name,code,...args)=>({name,program,args:['-e',code,...args]});
  function repo(name){
    const directory=join(root,name),repository='test/'+name;
    mkdirSync(directory);
    const run=(...args)=>git(directory,...args);
    run('init','--template=','--initial-branch=develop');
    run('remote','add','origin','https://github.com/'+repository+'.git');
    writeFileSync(join(directory,'.gitignore'),'dist/\n');
    run('add','.gitignore');
    const base=run('commit-tree',run('write-tree'),'-m','base');
    run('update-ref','refs/heads/develop',base);
    writeFileSync(join(directory,'源码.txt'),'candidate');
    run('add','源码.txt');
    const head=run('commit-tree',run('write-tree'),'-p',base,'-m','candidate');
    run('checkout','--detach',head);
    return {directory,repository,branch:'develop',base,head,checks:[node('验证','console.log("local-only")')]};
  }
  const cfg={taskId:randomUUID(),input:1,version:0,digest:'a'.repeat(64),repositories:[repo('app'),repo('front')]};
  const save=()=>writeFileSync(file,JSON.stringify(cfg),{mode:0o600});
  const run=(path=file)=>spawnSync(process.execPath,[cli,path],{cwd:root,encoding:'utf8',timeout:60000,
    env:{PATH:'/usr/bin:/bin',GH_TOKEN:'never-inherit',SSH_AUTH_SOCK:'never-inherit',AWS_SECRET_ACCESS_KEY:'never-inherit'}});
  function reject(pattern){
    save();
    writeFileSync(proof,'{"status":"pass"}',{mode:0o600});
    const result=run();
    assert.equal(result.status,1,result.stdout);
    assert.match(result.stderr,pattern);
    assert.equal(existsSync(proof),false);
    return result;
  }
  return {cfg,file,proof,local,save,run,reject,node,app:cfg.repositories[0],web:cfg.repositories[1]};
}

test('按两仓精确版本运行独立程序，环境最小化，日志与摘要一一对应',options,t=>{
  const f=fixture(t);
  const script=join(f.local,'本机验证');
  writeFileSync(script,'#!/usr/bin/env node\nconsole.log("local-script")\n',{mode:0o700});
  f.app.checks.push({name:'本机检查',program:script,args:[]});
  f.web.checks=[{...f.node('check web',`
    const fs=require("node:fs");
    if(process.env.GH_TOKEN||process.env.SSH_AUTH_SOCK||process.env.AWS_SECRET_ACCESS_KEY)process.exit(2);
    if(process.env.AXIS_FRONT!==process.cwd()||process.argv[1]!=="$(echo test)")process.exit(3);
    fs.mkdirSync("dist");
    fs.writeFileSync("dist/build","generated");
    console.error("local-web");
  `,'$(echo test)'),env:{AXIS_FRONT:f.web.directory}}];
  git(f.web.directory,'remote','set-url','origin','git@github.com:test/front.git');
  f.save();
  const result=f.run();
  assert.equal(result.status,0,result.stderr);
  assert.doesNotMatch(result.stdout+result.stderr,/local-only|local-web|local-script|never-inherit/);
  const receipt=JSON.parse(readFileSync(f.proof,'utf8'));
  const logs=readdirSync(f.local).filter(x=>x.endsWith('.log')).sort();
  assert.equal(logs.length,3);
  assert.equal(statSync(f.proof).mode&0o777,0o600);
  const log=name=>{
    const path=join(f.local,logs.shift());
    assert.equal(statSync(path).mode&0o777,0o600);
    return {name,digest:createHash('sha256').update(readFileSync(path)).digest('hex')};
  };
  const {repositories,...meta}=f.cfg;
  assert.deepEqual(receipt,{...meta,status:'pass',results:repositories.map(({repository,base,head,checks})=>
    ({repository,base,head,checks:checks.map(c=>log(c.name))}))});
});

test('准备时整组拒绝错误来源、父提交、HEAD 和不干净目录，失败撤销上一版回执',options,t=>{
  const f=fixture(t);
  const original={...f.web};
  const reject=(change,pattern)=>{
    Object.assign(f.web,original,change);
    f.reject(pattern);
    assert.ok(!readdirSync(f.local).some(x=>x.endsWith('.log')));
  };
  reject({repository:'test/wrong'},/origin/);
  reject({base:'3'.repeat(40)},/唯一父提交/);
  reject({head:'3'.repeat(40)},/HEAD/);
  reject({directory:f.app.directory},/独立/);
  reject({branch:'main'},/分支/);
  const cwd=f.web.directory;
  git(cwd,'update-ref','refs/remotes/origin/develop',original.head);
  reject({},/跟踪的开发分支与指定基准不符/);
  git(cwd,'update-ref','refs/remotes/origin/develop',original.base);
  const other=git(cwd,'commit-tree',git(cwd,'write-tree'),'-m','other');
  const merge=git(cwd,'commit-tree',git(cwd,'write-tree'),'-p',original.base,'-p',other,'-m','merge');
  git(cwd,'checkout','--detach',merge);
  reject({head:merge},/唯一父提交/);
  git(cwd,'checkout','--detach',original.head);
  writeFileSync(join(cwd,'extra.txt'),'local');
  reject({},/未跟踪/);
  git(cwd,'add','extra.txt');
  reject({},/暂存区/);
});

test('拒绝前一个程序对其他仓的修改，即使文件被标为 assume-unchanged',options,t=>{
  const f=fixture(t);
  git(f.web.directory,'update-index','--assume-unchanged','源码.txt');
  f.app.checks=[f.node('交叉变更','require("node:fs").writeFileSync(process.argv[1],"modified!")',join(f.web.directory,'源码.txt'))];
  f.reject(/test\/front 跟踪文件内容已变化/);
  assert.equal(readdirSync(f.local).filter(x=>x.endsWith('.log')).length,1);
});

test('在检查期间切换 HEAD、命令失败或写入伪造回执均不得通过，日志原文不外传',options,t=>{
  const f=fixture(t);
  f.app.checks=[f.node('失败','require("node:fs").writeFileSync(process.argv[1],"pass");console.log("raw-output");process.exit(12)',f.proof)];
  const result=f.reject(/执行失败 12/);
  assert.doesNotMatch(result.stdout+result.stderr,/raw-output/);
  f.web.checks=[{name:'切换版本',program:'/usr/bin/git',args:['checkout','--detach',f.web.base]}];
  f.app.checks=[f.node('首项','')];
  f.reject(/HEAD/);
});

test('拒绝来自仓库、链接、宽松权限或隐含命令的清单，验证前不执行任何检查',options,t=>{
  const f=fixture(t),check=f.app.checks[0];
  assert.match(f.run('https://example.invalid/RUN.json').stderr,/请在本机运行/);
  for(const bad of [{program:'node'},{args:'npm run test'},{env:{NODE_OPTIONS:'--inspect'}},
    {env:{GH_TOKEN:'forbidden'}},{env:{PATH:f.web.directory}}]){
    f.app.checks=[{...check,...bad}];
    f.reject(/程序|参数|环境/);
  }
  f.app.checks=[check];
  chmodSync(check.program,0o720);
  f.reject(/检查程序必须由本人或系统维护/);
  chmodSync(check.program,0o700);
  f.save();
  const injected=join(f.app.directory,'RUN.json');
  chmodSync(f.app.directory,0o700);
  writeFileSync(injected,JSON.stringify(f.cfg),{mode:0o600});
  assert.match(f.run(injected).stderr,/Git 工程/);
  chmodSync(f.file,0o644);
  assert.match(f.run().stderr,/0600/);
  rmSync(f.file);
  symlinkSync(injected,f.file);
  assert.match(f.run().stderr,/独立本机文件/);
  assert.ok(!readdirSync(f.local).some(x=>x.endsWith('.log')));
});

test('复核配置和汇总日志，检查程序不得替换前一项日志或修改任务绑定',options,t=>{
  const f=fixture(t);
  f.web.checks=[f.node('修改配置','require("node:fs").appendFileSync(process.argv[1]," ")',f.file)];
  f.reject(/配置在执行期间发生变化/);
  f.web.checks=[f.node('修改记录',`
    const fs=require("node:fs"),p=require("node:path"),root=process.argv[1];
    for(const log of fs.readdirSync(root).filter(x=>x.startsWith("check-1-")))fs.appendFileSync(p.join(root,log),"!");
  `,f.local)];
  f.reject(/检查日志在执行后发生变化/);
});

test('独立验证按主机、仓库和登记协议核对 Codeup 与 GitHub，SSH 允许标准端口',options,t=>{
  const f=fixture(t);
  Object.assign(f.app,{repository:'codeup.aliyun.com/team/group/app',
    cloneUrl:'git@codeup.aliyun.com:team/group/app.git',branch:'dev/v1.2'});
  f.web.cloneUrl='https://github.com/test/front.git';
  f.reject(/origin/);
  git(f.app.directory,'remote','set-url','origin','https://codeup.aliyun.com/team/group/app.git');
  f.reject(/origin/);
  git(f.app.directory,'remote','set-url','origin','ssh://git@codeup.aliyun.com:22/team/group/app.git');
  f.save();
  const result=f.run();
  assert.equal(result.status,0,result.stderr);
  const proof=JSON.parse(readFileSync(f.proof,'utf8'));
  assert.deepEqual(proof.results.map(r=>r.cloneUrl),[f.app.cloneUrl,f.web.cloneUrl]);
  f.app.cloneUrl='https://fixture-unsafe@codeup.aliyun.com/team/group/app.git';
  assert.doesNotMatch(f.reject(/仓库或克隆地址/).stderr,/fixture-unsafe/);
});
