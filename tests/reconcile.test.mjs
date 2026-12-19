import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {checkPermit} from '../steer-engine-management/rd-reconcile.mjs';
import {checkout,DeliveryError,instructions,planPush,publish} from '../steer-engine-management/development-github.mjs';

const app='code/team/web/App.jsx';
const taskBody='export const views = ["task"];\n';
const mainBody='export const views = ["main"];\n';
const mergedBody='export const views = ["task", "main"];\n';

function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'steer-reconcile-')));
  const path=process.env.PATH,real=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  t.after(()=>{process.env.PATH=path;rmSync(home,{recursive:true,force:true});});
  const git=(...args)=>execFileSync(real,['-C',home,'-c','user.name=Test','-c','user.email=test@example.org',
    '-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false',...args],{encoding:'utf8',stdio:'pipe'}).trim();
  const task=randomUUID(),ref='steer/'+task+'/code',remote='team/web.git';
  git('init','-b','main','seed');
  const save=(name,content)=>writeFileSync(join(home,'seed',name),content);
  const commit=subject=>{
    git('-C','seed','add','.');
    git('-C','seed','commit','-m',subject);
    return git('-C','seed','rev-parse','HEAD');
  };
  save('App.jsx','export const views = [];\n');
  const initial=commit('common');
  git('-C','seed','switch','-c',ref);
  save('App.jsx',taskBody);
  save('Task.jsx','export default "task";\n');
  const head=commit('Steer '+task+' code step 3 event 100');
  git('-C','seed','switch','main');
  save('App.jsx',mainBody);
  save('Main.jsx','export default "main";\n');
  const base=commit('upstream');
  mkdirSync(join(home,'team'));
  git('clone','--bare','seed',remote);

  // GitHub 仅由临时裸仓模拟。限制传输协议，测试期间不能访问网络或真实凭据。
  writeFileSync(join(home,'git'),'#!/bin/sh\nexport GIT_ALLOW_PROTOCOL=file\nexec "'+real+
    '" -c "url.file://'+home+'/.insteadOf=https://github.com/" "$@"\n',{mode:0o700});
  writeFileSync(join(home,'gh'),'#!/bin/sh\n[ "$4" = user ] && echo test\n',{mode:0o700});
  process.env.PATH=home+':'+path;

  const file=join(home,'steer-node','reconcile',task+'.json');
  mkdirSync(dirname(file),{recursive:true,mode:0o700});
  const ticket={task,repo:'team/web',branch:'main',head,base,key:24,until:Date.now()+3600000,paths:['App.jsx']};
  const approve=changes=>writeFileSync(file,JSON.stringify({...ticket,...changes}),{mode:0o600});
  let id=100;
  const open=async()=>{
    const scope={home,cwd:mkdtempSync(join(home,'work-')),doc:join(home,'store'),task,event:String(++id),
      draftWorker:true,input:{task,githubDelivery:true,handoff:{},quality:{},codeDelivery:1,authorizedAction:false,
        config:{type:'rd.develop',key:24},step:2,attempt:2,previous:[],feedback:'请解决 App.jsx 的主线冲突',
        repositories:[{kind:'code',path:ticket.repo,branch:ticket.branch}],
        branchPolicy:{skill:'@role/steer-branch-management',version:'1',heads:[[head,head]]}}};
    await checkout(scope);
    return scope;
  };
  const candidate=async()=>{
    const scope=await open();
    assert.match(scope.repos[0].tree,/^[0-9a-f]{40}$/);
    const text=readFileSync(join(scope.cwd,app),'utf8');
    assert.match(text,/^<<<<<<<.*$[\s\S]*^=======$[\s\S]*^>>>>>>>/m);
    assert.ok(text.includes(taskBody)&&text.includes(mainBody));
    assert.match(instructions(scope),/App\.jsx/);
    return scope;
  };
  const checkRemote=()=>{
    assert.equal(git('-C',remote,'rev-parse',ref),head);
    assert.equal(git('-C',remote,'rev-parse','main'),base);
  };
  return {git,initial,head,base,ticket,approve,open,candidate,checkRemote,file};
}

function archive(scope,content){
  const dest=join(scope.doc,scope.event,app);
  mkdirSync(dirname(dest),{recursive:true});
  writeFileSync(dest,content);
  writeFileSync(join(scope.cwd,app),content);
  return [{name:app,content,sha256:createHash('sha256').update(content).digest('hex')}];
}

test('没有节点许可或许可绑定的提交不匹配时，仍检出原任务分支',async t=>{
  const {initial,head,approve,open,checkRemote}=fixture(t);
  for(const changes of [null,{head:initial},{base:initial},{key:8},{paths:['App.java']},{paths:['../App.jsx']}]){
    if(changes)approve(changes);
    const scope=await open(),repo=scope.repos[0];
    assert.equal(repo.tree,undefined);
    assert.equal(repo.before,head);
    assert.equal(readFileSync(join(scope.cwd,app),'utf8'),taskBody);
    assert.equal(existsSync(join(repo.dir,'Main.jsx')),false);
  }
  checkRemote();
});

test('冲突必须逐个声明并解决，不能提交冲突标记或原样选取任一侧',async t=>{
  const {approve,candidate,checkRemote}=fixture(t);
  approve();
  for(const choice of ['omitted','markers','task','main']){
    const scope=await candidate();
    const content=choice==='task'?taskBody:choice==='main'?mainBody:readFileSync(join(scope.cwd,app),'utf8');
    const files=choice==='omitted'?[]:archive(scope,content);
    await assert.rejects(planPush(scope,files),DeliveryError,choice);
  }
  checkRemote();
});

test('检出后节点许可到期，合并结果不能制备提交',async t=>{
  const {approve,candidate,ticket,checkRemote}=fixture(t);
  approve();
  const scope=await candidate(),files=archive(scope,mergedBody);
  t.mock.method(Date,'now',()=>ticket.until+1);
  await assert.rejects(planPush(scope,files),DeliveryError);
  checkRemote();
});

test('按清单解决冲突后，预备提交保留任务与主线双父及双方新增文件',async t=>{
  const {git,head,base,approve,candidate,checkRemote}=fixture(t);
  approve();
  const scope=await candidate(),repo=scope.repos[0];
  const result=await planPush(scope,archive(scope,mergedBody));
  assert.deepEqual(result,[[head,repo.after]]);
  const inspect=(...args)=>git('--git-dir='+repo.meta,...args);
  assert.equal(inspect('log','-1','--format=%P',repo.after),head+' '+base);
  assert.equal(inspect('show',repo.after+':App.jsx'),mergedBody.trim());
  for(const [parent,name] of [[head,'Task.jsx'],[base,'Main.jsx']])
    assert.equal(inspect('rev-parse',repo.after+':'+name),inspect('rev-parse',parent+':'+name));
  checkRemote();
});

test('预备提交后撤销节点许可，拒绝向远端推送',async t=>{
  const {approve,candidate,checkRemote}=fixture(t);
  approve();
  const scope=await candidate();
  await planPush(scope,archive(scope,mergedBody));
  await checkPermit(scope,scope.repos[0]);
  approve({until:1});
  await assert.rejects(publish(scope),/冲突与本轮核对范围/);
  checkRemote();
});

test('独立核对岗位对应的仓库许可，过期时不能回退到旧许可',async t=>{
  const {ticket,file,approve,candidate,open,checkRemote}=fixture(t);
  const front=file.replace(/\.json$/,'.24.json');
  const backend=file.replace(/\.json$/,'.8.json');
  approve();
  writeFileSync(front,JSON.stringify({...ticket,until:1}),{mode:0o600});
  assert.equal((await open()).repos[0].tree,undefined);
  writeFileSync(front,JSON.stringify(ticket));
  const scope=await candidate();
  writeFileSync(backend,JSON.stringify({...ticket,key:8}),{mode:0o600});
  approve({until:1});
  await checkPermit(scope,scope.repos[0]);
  checkRemote();
});

test('冲突重试只读原轮同仓同版本的安全源码，不替换工作树，不继承验收',async t=>{
  const {appendConflictDraft}=await import('../steer-engine-management/rd-reconcile.mjs');
  const {approve,open,checkRemote}=fixture(t);
  approve({});
  const scope=await open(),repo=scope.repos[0],event='99';
  const root=join(scope.doc,event);
  mkdirSync(dirname(join(root,app)),{recursive:true,mode:0o700});
  writeFileSync(join(root,app),mergedBody,{mode:0o400});
  writeFileSync(join(root,'code/team/web/password.txt'),'ignored',{mode:0o400});
  const store=(kind,value)=>writeFileSync(join(scope.doc,kind+'-'+event+'.json'),JSON.stringify(value),{mode:0o400});
  store('work',{event,step:scope.input.step,task:scope.task,repos:[{prefix:repo.prefix,base:repo.before}]});
  store('read',{event,version:'1'});
  const before=readFileSync(join(scope.cwd,app),'utf8');
  scope.inputs=[];
  scope.input.handoff={resumeFrom:event,version:'1'};
  scope.input.workDraft={resumeFrom:event};
  await appendConflictDraft(scope);
  assert.equal(scope.inputs.length,0);
  scope.input.retryStep=true;
  const head=repo.before;
  repo.before='a'.repeat(40);
  await appendConflictDraft(scope);
  assert.equal(scope.inputs.length,0);
  repo.before=head;
  await appendConflictDraft(scope);
  await appendConflictDraft(scope);
  assert.equal(scope.inputs.length,1);
  const ref=scope.inputs[0];
  assert.equal(ref.draft,true);
  assert.equal(ref.event,event);
  assert.deepEqual(ref.files.map(f=>f.name),[app]);
  assert.equal(readFileSync(ref.files[0].path,'utf8'),mergedBody);
  assert.equal(readFileSync(join(scope.cwd,app),'utf8'),before);
  checkRemote();
});
