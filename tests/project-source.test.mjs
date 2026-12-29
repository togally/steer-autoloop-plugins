import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {configureSource,prepareSources,verifySources} from '../steer-engine-management/lab/project-source.mjs';
import {dir,manifest,store} from '../steer-engine-management/lab/files.mjs';

function example(t){
  const home=realpathSync.native(mkdtempSync(join(tmpdir(),'steer-access-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const id=randomUUID(),projectId=randomUUID(),root=join(home,'tasks',id);
  const row={path:'codeup.aliyun.com/team/group/app',branch:'main',kind:'code',
    cloneUrl:'git@codeup.aliyun.com:team/group/app.git'};
  const task={scope:'formal',id,assignment:{projectId,repositories:[row]},messages:[]};
  const file=join(root,'task.json');
  const cwd=dir(join(root,'work'));
  store(file,task);
  const options={task,cwd,leadAccess:true,signal:new AbortController().signal};
  const calls=[];
  const tools={
    async checkRemote(remote,branch,method){
      calls.push([remote,branch,method]);
      return {sha:'c'.repeat(40)};
    },
    async checkoutBase({repository,cloneUrl,base,method,destination,gitDir}){
      assert.equal(repository,row.path);
      assert.equal(cloneUrl,row.cloneUrl);
      assert.equal(method,'ssh');
      assert.equal(gitDir.startsWith(cwd),false);
      writeFileSync(join(dir(destination),'README.md'),'test');
      return {base};
    }
  };
  const run=()=>prepareSources(home,options,tools);
  return {home,file,options,row,run,calls,tools};
}

test('受限回合只核对本单副本，撤销授权或源码被改后禁止继续',async t=>{
  const {home,file,options:{task,cwd},run,calls}=example(t);
  configureSource('allow',file,'1');
  await run();
  const verify=()=>verifySources(home,task,cwd,true);
  verify();
  assert.throws(()=>verifySources(home,task,cwd,false),/授权/);
  configureSource('revoke',file,'1');
  assert.throws(verify,/授权/);
  configureSource('allow',file,'1');
  writeFileSync(join(cwd,task.sourceSnapshots[0].folder,'README.md'),'changed');
  assert.throws(verify,/参考源码/);
  assert.equal(calls.length,1);
});

test('本机读取授权只匹配本项目、协议和分支，副本不进入交付，重复执行不重新拉取',async t=>{
  const {run,file,options,row,calls}=example(t);
  const {task,cwd}=options;
  await run();
  assert.equal(calls.length,0);
  assert.match(configureSource('list',file),/1 code git@codeup/);
  configureSource('allow',file,'1');
  const initial=task.assignment.projectId;
  task.assignment.projectId=randomUUID();
  await run();
  task.assignment.projectId=initial;
  row.branch='other';
  await run();
  row.branch='main';
  const ssh=row.cloneUrl;
  row.cloneUrl='https://'+row.path+'.git';
  await run();
  row.cloneUrl=ssh;
  options.leadAccess=false;
  await run();
  assert.equal(calls.length,0);
  options.leadAccess=true;
  await run();
  await run();
  assert.deepEqual(calls,[[ssh,'main','ssh']]);
  const folder=task.messages[0].text.match(/\.sources\/repo-[a-f0-9]+/)[0];
  assert.equal(existsSync(join(cwd,folder,'README.md')),true);
  assert.deepEqual(manifest(cwd),[]);
  writeFileSync(join(cwd,folder,'README.md'),'changed');
  await assert.rejects(run,/参考源码已变化/);
});

test('撤销授权和检出中途撤销均不将源码移入工作区，伪造地址无法登记',async t=>{
  const {run,file,options,row,calls,tools}=example(t);
  assert.throws(()=>configureSource('allow',file,'2'));
  configureSource('allow',file,'1');
  configureSource('revoke',file,'1');
  await run();
  assert.equal(calls.length,0);
  configureSource('allow',file,'1');
  const checkout=tools.checkoutBase;
  tools.checkoutBase=async input=>{
    configureSource('revoke',file,'1');
    return checkout(input);
  };
  await assert.rejects(run,/授权已变化/);
  assert.equal(options.task.messages.length,0);
  row.cloneUrl='https://user:secret@codeup.aliyun.com/team/app.git';
  store(file,options.task);
  assert.throws(()=>configureSource('allow',file,'1'),e=>!e.message.includes('secret'));
});
