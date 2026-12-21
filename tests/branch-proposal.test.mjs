import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,realpathSync,existsSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {cleanupHandler,executeCleanup,executeProposal} from '../steer-engine-management/branch-cleanup.mjs';
import {validProposalResults} from '../steer-engine-management/branch-proposal.mjs';
import {deliver,isolate,prepareGithub} from '../steer-engine-management/development-work.mjs';
import {checkout,git as workerGit,instructions,planPush,publish} from '../steer-engine-management/development-github.mjs';
import {migrationGuide} from '../steer-engine-management/rd-migrations.mjs';
import {reconcileHint} from '../steer-engine-management/rd-reconcile.mjs';
import {validateChecks} from '../steer-engine-management/rd-checks.mjs';
import {workerMqttHub} from '../steer-engine-management/worker-mqtt-hub.mjs';
import {workerTopics} from '../steer-engine-management/worker-mqtt-transport.mjs';

function fixture(t,options={}){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'proposal-'))),path=process.env.PATH;
  const real=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  t.after(()=>{process.env.PATH=path;rmSync(root,{recursive:true,force:true});});
  const task=randomUUID(),branchTask=options.revision?randomUUID():task,kind=options.kind||'code',name='steer/'+branchTask+'/'+kind;
  const remote='team/catalog.git',repo='team/catalog',target='refs/heads/develop',ref='refs/heads/'+name;
  const git=(dir,...args)=>execFileSync(real,['-C',join(root,dir),'-c','user.name=Test','-c','user.email=test@example.org',...args],
    {encoding:'utf8',stdio:'pipe'}).trim();
  const edit=(f,text)=>{
    mkdirSync(dirname(join(root,'seed',f)),{recursive:true});
    writeFileSync(join(root,'seed',f),text);
    git('seed','add',f);
    git('seed','commit','-m','fixture');
    return git('seed','rev-parse','HEAD');
  };
  mkdirSync(join(root,'team'));
  git('','init','-b','develop','seed');
  const file=options.file||(options.indent?'Job.java':'app.ts');
  const initial=edit(file,options.base||'initial\n');
  git('seed','branch','main');
  git('seed','switch','-c',name);
  const head=edit(file,options.task||'changed\n');
  git('seed','switch','develop');
  if(options.develop)edit(file,options.develop);
  const base=edit('latest.txt','elsewhere\n');
  git('','clone','--bare','seed',remote);
  const tip=key=>git(remote,'for-each-ref','--format=%(objectname)',key);
  const update=(key,sha)=>git(remote,'update-ref',...(sha?[key,sha]:['-d',key]));
  const id=()=>randomUUID();
  const repositories=[{kind,path:repo,branch:options.revision?'develop':'main'}];
  const command=(op='INSPECT')=>{
    const requestId=id();
    return {type:'BRANCH_CLEANUP',schemaVersion:1,tenant:'steer',operationId:requestId,requestId,traceId:requestId,
      engineId:'17',engineEpoch:'epoch',createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+90000).toISOString(),
      payload:{op,version:1,skill:'@role/steer-branch-management',task,branchTask,event:'2130123456789123456',
        login:'tester',workerKey:'worker',finished:true,heads:[head],repositories:structuredClone(repositories)}};
  };
  const handler=cleanupHandler(root,{engineId:'17',workerKey:'worker'},()=>false);
  const pins=join(root,'steer-node','branch-pins');
  mkdirSync(pins,{recursive:true});
  const pin=join(pins,branchTask+'.json');
  writeFileSync(pin,JSON.stringify([{prefix:kind+'/'+repo,head:initial,branch:repositories[0].branch,
    ...(options.revision&&{task})}]),{mode:0o600});
  const posts=join(root,'posts'),count=()=>existsSync(posts)?readFileSync(posts,'utf8').trim().split('\n').length:0;
  const status=join(root,'history');
  const rows=value=>writeFileSync(status,JSON.stringify(value));
  rows([]);
  const pr=patch=>({number:31,state:'open',draft:false,merged_at:null,merge_commit_sha:null,source:repo,
    target:repo,head:name,base:'develop',sha:head,baseSha:base,mergeable:true,...patch});
  writeFileSync(join(root,'git'),'#!/bin/sh\nexport GIT_ALLOW_PROTOCOL=file\nexec "'+real+
    '" -c "url.file://'+root+'/.insteadOf=https://github.com/" "$@"\n',{mode:0o700});
  // 仅使用本地 Git 对象，GitHub API 替身按请求中的 head、base 与提交版本回读，不允许合入或清理。
  writeFileSync(join(root,'gh'),[
    '#!/usr/bin/env node',
    'const fs=require("node:fs"),args=process.argv.slice(2),target=args[3],data='+JSON.stringify({root,posts,status,real,remote})+';',
    'if(target==="user"){console.log("tester");process.exit(0);}',
    'if(target==="repos/team/books/pulls"&&args[5]==="GET"){console.log("[]");process.exit(0);}',
    'if(!target.startsWith("repos/team/catalog/pulls"))process.exit(1);',
    'const field=k=>args.find(v=>v.startsWith(k+"="))?.slice(k.length+1);',
    'const all=JSON.parse(fs.readFileSync(data.status)),head=field("head");',
    'for(const row of all)if(row.follow)row.sha=require("node:child_process").execFileSync(data.real,["-C",data.root+"/"+data.remote,"rev-parse","refs/heads/"+row.head],{encoding:"utf8"}).trim();',
    'if(args[5]==="POST"){',
    ' if(field("base")!=="develop"||field("draft")!=="false")process.exit(2);',
    ' fs.appendFileSync(data.posts,head+"\\n");',
    ' const sha=require("node:child_process").execFileSync(data.real,["-C",data.root+"/"+data.remote,"rev-parse","refs/heads/"+head],{encoding:"utf8"}).trim();',
    ' all.push({...'+JSON.stringify(pr(options.afterPost)) +',head,sha});fs.writeFileSync(data.status,JSON.stringify(all));',
    ' process.exit(1); // 写成功后丢失响应',
    '}',
    'if(args[5]!=="GET")process.exit(3);',
    'if(target.endsWith("/pulls")){',
    ' if(field("state")!=="all"||field("base")!=="develop"||!head.startsWith("team:"))process.exit(4);',
    ' console.log(JSON.stringify(all.filter(r=>r.head===head.slice(5)&&r.base==="develop")));',
    '}else console.log(JSON.stringify(all.find(r=>target.endsWith("/"+r.number))));'
  ].join('\n'),{mode:0o700});
  process.env.PATH=root+':'+path;
  const run=async(op='INSPECT')=>(await handler(command(op))).results[0];
  return {task,branchTask,root,command,run,handler,git,remote,pin,repo,initial,head,base,ref,name,target,tip,update,count,rows,pr};
}

function rework(f,key=24){
  const {task,head,repo,root}=f,branchTask=randomUUID();
  const policy={skill:'@role/steer-branch-management',version:'1',branchTask,
    continuations:[{branchTask:f.branchTask,head}],reconcile:[{index:0,number:31,head}]};
  let event=400;
  return async(changes={},worker={checkBranchWrite:async()=>{}})=>{
    const scope={task,event:String(++event),home:root,cwd:mkdtempSync(join(root,'project-')),doc:join(root,'store'),
      draftWorker:worker,checkActive:async()=>{},input:{task,mode:'auto',step:4,attempt:1,githubDelivery:true,
        config:{type:'rd.develop',key},quality:{version:1,kind:key===8?'java':'general'},handoff:{},
        authorizedAction:false,codeDelivery:1,repositories:[{kind:'code',path:repo,branch:'develop'}],
        branchPolicy:{...structuredClone(policy),...changes}}};
    await checkout(scope);
    return scope;
  };
}

function resolution(scope,content,file='app.ts'){
  const r=scope.repos[0],name=r.prefix+'/'+file;
  mkdirSync(join(scope.doc,scope.event,r.prefix),{recursive:true});
  writeFileSync(join(scope.doc,scope.event,name),content);
  writeFileSync(join(r.dir,file),content);
  return [{name,content,sha256:createHash('sha256').update(content).digest('hex')}];
}

function workflow(f,number){
  const {root,task,head,repo}=f;
  const workplace=mkdtempSync(join(root,'worker-'));
  const repositories=[{kind:'code',path:repo,branch:'develop'}],branchTask=randomUUID();
  const continuations=[{branchTask:f.branchTask,head}];
  const id={skill:'@role/steer-branch-management',version:'1',branchTask,continuations};
  const prepare=async output=>{
    const reviewing=!!output;
    const job={rule:{prompt:''},context:{events:[{id:'steer-'+(reviewing?'9102':'9101')}]},
      development:{task,mode:'auto',step:reviewing?5:4,attempt:1,githubDelivery:true,repositories,
        config:reviewing?{type:'rd.review',key:32}:{type:'rd.develop',key:8},
        handoff:{version:'1',instructions:'按本轮原件交接'},authorizedAction:false,ledger:[],
        previous:reviewing?[{step:4,event:'9101',output}]:[],
        ...(reviewing?{codeReview:1,branchPolicy:{...id,heads:JSON.parse(output).github}}:{
          codeDelivery:1,quality:{version:1,kind:'java',development:true,targets:[],due:[]},
          branchPolicy:{...id,autoReconcile:true,reconcile:[{index:0,head,number}]}
        })}};
    const scope=await prepareGithub({...isolate(workplace,job),home:root,draftWorker:{checkBranchWrite:async()=>{}}},job);
    scope.checkActive=async()=>{};
    return {scope,prompt:job.rule.prompt};
  };
  const finish=async(scope,files,evidence)=>{
    const manifest={event:scope.event,task:scope.task,outcome:'completed',files,evidence:JSON.stringify(evidence),
      handoff:scope.readSet.index.map(row=>({event:row.event,note:'按原件检查双方行为是否保留'})),
      ...(scope.input.quality&&{quality:{version:1,items:[]}})};
    writeFileSync(join(scope.cwd,scope.name),JSON.stringify(manifest));
    execFileSync(process.execPath,['.steer-check.mjs'],{cwd:scope.cwd,stdio:'pipe'});
    return (await deliver(scope,'已核对本次申请的两端行为与交接',async()=>{})).output;
  };
  const propose=async sha=>{
    const command=f.command('PROPOSE');
    Object.assign(command.payload,{repositories,branchTask,continuations,heads:[sha]});
    return (await f.handler(command)).results[0];
  };
  return {prepare,finish,propose};
}

function verifyFile(scope,name,content){
  writeFileSync(join(scope.cwd,name),content);
  return {name,sha256:createHash('sha256').update(content).digest('hex')};
}

for(const [number,route] of [[71,'inbox'],[72,'reports']]){
  test('Java 同路径冲突无需用户反馈，复核精确版本后交接审查和复提 · '+route,async t=>{
    // 仅用隔离文本模拟两项不同需求先后触及同一访问规则。节点验收回执由测试替身提供。
    const file='src/main/java/org/example/access/RouteGuard.java';
    const f=fixture(t,{file,base:'home\n',task:'home '+route+'\n',develop:'home account\n',
      afterPost:{number,mergeable:false}});
    const {prepare,finish,propose}=workflow(f,number);
    assert.deepEqual(await f.run('PROPOSE'),{state:'CONFLICT',number});
    f.rows([f.pr({number,baseSha:f.initial,mergeable:null})]);
    const {scope,prompt}=await prepare(),r=scope.repos[0];
    assert.equal(scope.input.feedback,undefined);
    assert.match(prompt,/平台自动派发/);
    assert.match(prompt,/RouteGuard\.java/);
    assert.equal(existsSync(join(f.root,'steer-node','reconcile')),false);
    await migrationGuide(r,new AbortController().signal);
    assert.equal(await workerGit(r,'rev-parse','--is-shallow-repository'),'false');
    const digest=path=>createHash('sha256').update(readFileSync(join(r.dir,path))).digest('hex');
    scope.originalFiles=new Map([file,'latest.txt'].map(path=>[r.prefix+'/'+path,digest(path)]));
    const changed=verifyFile(scope,r.prefix+'/'+file,'home account '+route+'\n');
    const evidence=new Map();
    scope.verification={plan:{kind:'java',repos:[r]},evidence};
    const decision={implementation:'implemented',detail:'核对任务入口和基准新增的账号入口均保留'};
    await assert.rejects(finish(scope,[changed],decision),/尚未完成实测/);
    evidence.set(r.prefix,{files:new Map([[file,digest(file)],['latest.txt',digest('latest.txt')]]),summary:'fixture'});
    const output=await finish(scope,[changed],decision),receipt=JSON.parse(output);
    assert.deepEqual(receipt.github,[[f.head,r.after]]);
    assert.equal(receipt.checks.passed,true);
    assert.equal(f.git(f.remote,'show','-s','--format=%P',r.after),f.head+' '+f.base);
    assert.equal(f.tip(f.target),f.base);
    f.rows([f.pr({number,sha:r.after})]);
    const {scope:review}=await prepare(output);
    assert.equal(review.repos[0].before,r.after);
    assert.equal(readFileSync(join(review.repos[0].dir,file),'utf8'),'home account '+route+'\n');
    const report=verifyFile(review,'review.txt','对照两端版本，检查规则和验收输入');
    const result=JSON.parse(await finish(review,[report],{gate:{blockers:[],ownerKeys:[]}}));
    assert.deepEqual(result.github,[[r.after,r.after]]);
    assert.deepEqual(await propose(r.after),{state:'OPEN',number});
    assert.equal(f.count(),1);
    assert.equal(f.tip(f.target),f.base);
  });
}

test('自动冲突消失时只交回核对说明，按真实预检和交付入口约束代码写入',async t=>{
  const f=fixture(t);
  f.rows([f.pr()]);
  const {prepare,finish}=workflow(f,31);
  const {scope,prompt}=await prepare();
  assert.match(prompt,/已无待解决冲突/);
  const report=verifyFile(scope,'check.txt','已复核最新主线和本轮任务版本，目前无冲突');
  const receipt=JSON.parse(await finish(scope,[report],{implementation:'notApplicable',detail:'核对同一申请与当前开发分支已无冲突'}));
  assert.deepEqual(receipt.github,[[f.head,f.head]]);
  const fresh=await rework(f)({autoReconcile:true});
  await assert.rejects(planPush(fresh,resolution(fresh,'unrequested rewrite\n')),/冲突与本轮核对/);
  assert.equal(f.tip(f.ref),f.head);
});

test('自动指令只许修改已核验的冲突和配套测试，无关内容和岗位或格式不明的冲突拒绝交付',async t=>{
  const f=fixture(t,{develop:'diff\n'});
  f.rows([f.pr({mergeable:false})]);
  const open=rework(f);
  await assert.rejects(open({autoReconcile:true,reconcile:undefined}),/冲突与本轮核对/);
  const scope=await open({autoReconcile:true});
  const other=resolution(scope,'replacement\n','latest.txt');
  await assert.rejects(planPush(scope,[...other,...resolution(scope,'both\n')]),/只可修改/);
  const valid=await open({autoReconcile:true});
  await planPush(valid,[...resolution(valid,'test\n','app.test.ts'),...resolution(valid,'both\n')]);
  assert.equal(f.tip(f.ref),f.head);
});

test('不支持的代码冲突不按无需修复交回',async t=>{
  const f=fixture(t,{file:'data.sql',develop:'different\n'});
  f.rows([f.pr({mergeable:false})]);
  await assert.rejects(rework(f)({autoReconcile:true}),/冲突与本轮核对/);
});

test('首次冲突返工从真实提交推导清单，不用本地许可，只更新原分支且保留两个版本',async t=>{
  const f=fixture(t,{develop:'upstream\n'}),open=rework(f);
  f.rows([f.pr({mergeable:false})]);
  const first=await open();
  assert.match(reconcileHint(first.repos[0]),/app\.ts/);
  assert.equal(existsSync(join(f.root,'steer-node','reconcile')),false);
  assert.match(readFileSync(join(first.repos[0].dir,'app.ts'),'utf8'),/^<<<<<<< .*\nchanged\n=======\nupstream\n>>>>>>>/);
  await assert.rejects(planPush(first,resolution(first,'changed\n')),/冲突与本轮核对范围/);
  const current=await open({heads:[[f.head,f.head]]}),r=current.repos[0];
  await planPush(current,resolution(current,'changed and upstream\n'));
  f.rows([f.pr({number:44,mergeable:false})]);
  await assert.rejects(publish(current),/原合并申请/);
  f.rows([f.pr({mergeable:false})]);
  f.update(f.target,f.initial);
  await assert.rejects(publish(current),/基准更新/);
  f.update(f.target,f.base);
  assert.equal(f.tip(f.ref),f.head);
  await publish(current);
  assert.equal(f.tip(f.ref),r.after);
  assert.equal(f.tip(f.target),f.base);
  assert.equal(f.git(f.remote,'show','-s','--format=%P',r.after),f.head+' '+f.base);
  assert.equal(f.count(),0);
  await assert.rejects(open({heads:[[f.head,r.after]]}),/冲突与本轮核对范围/);
});

test('原申请、旧 pin、现场身份和岗位均需一致，普通反馈不能借用冲突许可',async t=>{
  const f=fixture(t,{develop:'upstream\n'}),open=rework(f);
  f.rows([f.pr({mergeable:false})]);
  await assert.rejects(open({},{}),/冲突与本轮核对范围/);
  await assert.rejects(open({}, {checkBranchWrite:async()=>{throw Error('任务已取消');}}),/任务已取消/);
  for(const entry of [{index:0,number:31,head:f.initial},{index:0,number:0,head:f.head},
      {index:0,number:31,head:f.head,paths:['app.ts']},{index:1,number:31,head:f.head}]){
    await assert.rejects(open({reconcile:[entry]}),/冲突与本轮核对范围/);
  }
  const wrong=await rework(f,8)();
  assert.equal(wrong.repos[0].tree,undefined);
  await assert.rejects(planPush(wrong,resolution(wrong,'edit\n')),/对应开发岗位/);
  const dir=join(f.root,'steer-node','reconcile');
  mkdirSync(dir);
  writeFileSync(join(dir,f.task+'.json'),JSON.stringify({repo:f.repo,task:f.task,key:24,branch:'develop',
    head:f.head,base:f.base,until:Date.now()+300000,paths:['app.ts']}),{mode:0o600});
  const ordinary=await open({reconcile:undefined,heads:[[f.head,f.head]]});
  assert.equal(ordinary.repos[0].tree,undefined);
  for(const changes of [{number:33},{draft:true},{state:'closed'},{base:'main'},{sha:f.initial},
      {source:'fork/catalog'},{head:f.name+'-review',sha:f.base}]){
    f.rows([f.pr(changes)]);
    await assert.rejects(open(),/原合并申请/);
  }
  f.rows([f.pr()]);
  writeFileSync(f.pin,JSON.stringify([{prefix:'code/team/other',branch:'main',head:f.initial}]));
  await assert.rejects(open(),/原任务或仓库/);
  assert.equal(f.tip(f.ref),f.head);
});

test('原 PR 冲突已消失时保留普通开发路径，不创建额外合并提交',async t=>{
  const f=fixture(t),open=rework(f);
  f.rows([f.pr({mergeable:false})]);
  const scope=await open();
  assert.equal(scope.repos[0].tree,undefined);
  assert.deepEqual(await planPush(scope,[]),[[f.head,f.head]]);
  assert.equal(f.tip(f.ref),f.head);
});

test('自动推导 Java 冲突仍须本轮最终字节的节点实测依据',async t=>{
  const f=fixture(t,{indent:true,develop:'upstream\n'}),open=rework(f,8);
  f.rows([f.pr({mergeable:false})]);
  const scope=await open(),r=scope.repos[0];
  const hash=path=>createHash('sha256').update(readFileSync(join(r.dir,path))).digest('hex');
  scope.originalFiles=new Map(['Job.java','latest.txt'].map(path=>[r.prefix+'/'+path,hash(path)]));
  const files=resolution(scope,'changed and upstream\n','Job.java');
  await assert.rejects(planPush(scope,files),/冲突与本轮核对范围/);
  const evidence=new Map(),record={files:new Map([['Job.java',hash('Job.java')],['latest.txt',hash('latest.txt')]]),summary:'fixture'};
  scope.verification={plan:{kind:'java',repos:[r]},evidence};
  assert.throws(()=>validateChecks(scope,{files},false),/尚未完成实测/);
  evidence.set(r.prefix,record);
  validateChecks(scope,{files},false);
  await planPush(scope,files);
  assert.equal(f.tip(f.ref),f.head);
});

test('引擎与接单节点按原主题往返，只转发匹配当前身份的提审和逐仓结果',async t=>{
  const {root,command,handler,count}=fixture(t);
  const db=new DatabaseSync(':memory:'),stop=new AbortController(),out=[],back=[];
  const settings={engineId:'17',engineEpoch:'epoch',clientId:'test-client'};
  const client={connected:true,publishAsync:async(topic,raw)=>out.push([topic,JSON.parse(raw)])};
  db.exec('CREATE TABLE keys(kind TEXT,name TEXT,hash TEXT)');
  const hash='c'.repeat(64);
  db.prepare('INSERT INTO keys VALUES (?,?,?)').run('worker','worker',hash);
  const hub=workerMqttHub({home:root,native:{db},settings,client,signal:stop.signal,
    send:async(...args)=>back.push(JSON.parse(JSON.stringify(args)))});
  t.after(()=>{stop.abort();db.close();});
  const state=new DatabaseSync(join(root,'steer-node','worker-mqtt.db'));
  state.prepare('INSERT INTO worker_credentials VALUES (?,?,?,?)').run('17','epoch','worker',hash);
  state.close();
  const c=command('PROPOSE'),{up,down}=workerTopics('17','worker');
  delete c.requestId;
  await hub.cleanup({...c,payload:{...c.payload,approved:[true]}});
  await hub.cleanup({...c,engineEpoch:'previous'});
  await hub.cleanup(c);
  assert.deepEqual(out,[[down,{...c,requestId:c.operationId}]]);
  const res=await handler(out[0][1]);
  const reply=patch=>hub.message(up,Buffer.from(JSON.stringify({...res,...patch})),{retain:false});
  reply({local:'DELETED'});
  reply({results:[{state:'OPEN',number:0}]});
  reply({results:[{state:'OPEN',number:31,approved:true}]});
  reply({workerKey:'other'});
  reply({});
  assert.deepEqual(back,[['BRANCH_CLEANUP_RESULT',c.operationId,{clientId:settings.clientId,workerKey:'worker',
    task:c.payload.task,event:c.payload.event,op:c.payload.op,results:[{state:'OPEN',number:31}]},c.traceId]]);
  assert.equal(count(),1);
});

test('正式提审只投 develop，复用同版并容忍历史及丢包，原分支和基线均不移动',async t=>{
  const f=fixture(t);
  const {run,command,handler,rows,pr,initial,tip,head,base,ref,target,count}=f;
  rows([pr({base:'main',number:22,draft:true}),pr({number:19,state:'closed',sha:initial})]);
  assert.deepEqual(await run(),{state:'MISSING',number:0});
  const payload=command('PROPOSE');
  const reply=await handler(payload);
  assert.deepEqual(reply.results,[{state:'OPEN',number:31}]);
  assert.equal(reply.local,undefined);
  assert.deepEqual(await handler(payload),reply);
  assert.deepEqual(await run('PROPOSE'),reply.results[0]);
  assert.equal(count(),1);
  assert.equal(tip(ref),head);
  assert.equal(tip(target),base);
  assert.ok(existsSync(f.pin));
  rows([]);
  assert.deepEqual((await handler(payload)).results,[{state:'MISSING',number:0}]);
  assert.equal(count(),1);
});

test('已有草稿不升级，已关闭不重开，拒绝错仓、漂移、重复、冲突和缺少 develop',async t=>{
  const {run,rows,pr,initial,update,target,ref,count}=fixture(t);
  for(const [list,state] of [
    [[pr({draft:true})],'DRAFT'],[[pr({state:'closed'})],'CLOSED'],[[pr({mergeable:false})],'MOVED'],
    [[pr({sha:initial})],'MOVED'],[[pr({baseSha:initial})],'MOVED'],[[pr({source:'fork/catalog'})],'ERROR'],
    [[pr({target:'team/other'})],'ERROR'],[[pr(),pr({number:32})],'CONFLICT']
  ]){
    rows(list);
    assert.equal((await run('PROPOSE')).state,state);
  }
  rows([]);
  update(target);
  assert.equal((await run('PROPOSE')).state,'NO_DEVELOP');
  update(ref,initial);
  assert.equal((await run('PROPOSE')).state,'MOVED');
  update(ref);
  assert.equal((await run('PROPOSE')).state,'MISSING');
  assert.equal(count(),0);
});

test('合并后删除任务分支仍认已合入版本，伪造合入记录不会通过',async t=>{
  const {run,rows,pr,update,head,ref,base,count}=fixture(t,{revision:true,develop:'changed\n'});
  const merged={state:'closed',merged_at:'2026-01-21T00:00:00Z'};
  rows([pr({...merged,merge_commit_sha:base})]);
  update(ref);
  assert.deepEqual(await run('PROPOSE'),{state:'MERGED',number:31});
  rows([pr({...merged,merge_commit_sha:'0'.repeat(40)})]);
  assert.equal((await run()).state,'ERROR');
  assert.equal(count(),0);
});

function followupCommit(f,tree,...parents){
  return f.git(f.remote,'commit-tree',f.git(f.remote,'rev-parse',tree+'^{tree}'),
    ...parents.flatMap(p=>['-p',p]),'-m','follow-up');
}
function mergedProposal(f,head,merge,review=false){
  const name=f.name+(review?'-review':'');
  const pr=f.pr({head:name,sha:head,state:'closed',merged_at:'2026-01-21T12:00:00Z',merge_commit_sha:merge});
  f.rows([pr]);
  f.update('refs/heads/'+name,head);
  f.update('refs/pull/31/head',head);
  f.update(f.target,merge);
  return pr;
}

test('只有已合并回执可以附带配对且不同的完整版本，旧回执仍有效',()=>{
  const old={state:'MERGED',number:31};
  const next={...old,mergedHead:'a'.repeat(40),mergeCommit:'b'.repeat(40)};
  assert.ok(validProposalResults([old,next]));
  for(const patch of [{state:'OPEN'},{state:'CLOSED'},{number:0},{number:'31'},{extra:true},
    {mergedHead:'A'.repeat(40)},{mergeCommit:'b'.repeat(39)},{mergeCommit:next.mergedHead}]){
    assert.equal(validProposalResults([{...next,...patch}]),false);
  }
  assert.equal(validProposalResults([{...old,mergedHead:next.mergedHead}]),false);
  assert.equal(validProposalResults([{...old,mergeCommit:next.mergeCommit}]),false);
});

for(const kind of ['code','docs'])test('只读复核原申请追加提交的合并和后续快进，原分支可已删除 · '+kind,async t=>{
  const f=fixture(t,{revision:true,kind});
  const mergedHead=followupCommit(f,f.base,f.head),mergeCommit=followupCommit(f,mergedHead,f.base,mergedHead);
  mergedProposal(f,mergedHead,mergeCommit);
  const latest=followupCommit(f,f.base,mergeCommit);
  f.update(f.target,latest);
  const expected={state:'MERGED',number:31,mergedHead,mergeCommit};
  assert.deepEqual(await f.run(),expected);
  assert.deepEqual(await f.run('PROPOSE'),{state:'MOVED',number:0});
  assert.equal(f.tip(f.ref),mergedHead);
  f.update(f.ref);
  assert.deepEqual(await f.run(),expected);
  assert.equal(f.tip(f.ref),'');
  assert.equal(f.tip(f.target),latest);
  assert.equal(f.count(),0);
  f.update('refs/pull/31/head',f.head);
  assert.notEqual((await f.run()).state,'MERGED');
});

test('追加合入拒绝错仓、错状态、多个申请、引用变化以及错误的父链和合入顺序',async t=>{
  const f=fixture(t);
  const {head,base,initial,update,target,ref}=f;
  const next=followupCommit(f,base,head),merge=followupCommit(f,next,base,next);
  const pr=mergedProposal(f,next,merge);
  const reject=async()=>assert.notEqual((await f.run()).state,'MERGED');
  for(const rows of [[{...pr,source:'other/catalog'}],[{...pr,target:'other/catalog'}],[{...pr,draft:true}],
    [{...pr,merged_at:null}],[{...pr,state:'open',merged_at:null}],[pr,{...pr,number:32}]]){
    f.rows(rows);
    await reject();
  }
  f.rows([pr]);
  update(ref,head);
  await reject();
  update(ref,next);
  update(target,followupCommit(f,next,base,merge));
  await reject();
  for(const wrong of [next,followupCommit(f,next,next,base),followupCommit(f,next,base,next,initial)]){
    mergedProposal(f,next,wrong);
    await reject();
  }
  const side=followupCommit(f,head,initial,head);
  mergedProposal(f,side,followupCommit(f,side,base,side));
  await reject();
  assert.equal(f.count(),0);
});

test('历史提交已在最新树内时跳过',async t=>{
  const a=fixture(t,{develop:'changed\n'});
  assert.notEqual(a.head,a.base);
  assert.deepEqual(await a.run('PROPOSE'),{state:'UNCHANGED',number:0});
  assert.equal(a.count(),0);
});

test('真冲突只在正式授权后提交原分支，回读原 PR 编号，不替用户合入或改写任何分支',async t=>{
  const b=fixture(t,{develop:'different\n',afterPost:{mergeable:null}});
  assert.deepEqual(await b.run(),{state:'CONFLICT',number:0});
  assert.equal(b.count(),0);
  assert.deepEqual(await b.run('PROPOSE'),{state:'CONFLICT',number:31});
  b.rows([b.pr({mergeable:false})]);
  assert.deepEqual(await b.run('PROPOSE'),{state:'CONFLICT',number:31});
  assert.equal(b.count(),1);
  assert.equal(readFileSync(join(b.root,'posts'),'utf8').trim(),b.name);
  assert.equal(b.tip(b.ref),b.head);
  assert.equal(b.tip(b.target),b.base);
  assert.equal(b.tip(b.ref+'-review'),'');
});

test('真冲突有旧草稿、已关申请、多义记录、来源不符或异常候选时不能另开申请',async t=>{
  const f=fixture(t,{develop:'different\n'});
  for(const [rows,state] of [
    [[f.pr({draft:true,mergeable:false,baseSha:f.initial})],'DRAFT'],[[f.pr({state:'closed'})],'CLOSED'],
    [[f.pr(),f.pr({number:32})],'CONFLICT'],[[f.pr({sha:f.initial})],'MOVED']
  ]){
    f.rows(rows);
    assert.equal((await f.run('PROPOSE')).state,state);
  }
  f.rows([]);
  f.update(f.ref+'-review',f.base);
  assert.equal((await f.run('PROPOSE')).state,'MOVED');
  assert.equal(f.count(),0);
});

test('develop 已推进且历史预合并引用消失，只有远端真实冲突才交回可派单的编号',async t=>{
  const f=fixture(t,{develop:'different\n'});
  for(const mergeable of [false,null]){
    f.rows([f.pr({baseSha:f.initial,mergeable,merge_commit_sha:mergeable===null?null:f.initial})]);
    assert.deepEqual(await f.run(),{state:'CONFLICT',number:31});
  }
  f.rows([f.pr({baseSha:f.head,mergeable:false})]);
  assert.equal((await f.run()).state,'MOVED');
  f.rows([f.pr({baseSha:f.initial,mergeable:false,merge_commit_sha:f.initial})]);
  f.update('refs/pull/31/merge',f.head);
  assert.equal((await f.run()).state,'MOVED');
  assert.equal(f.count(),0);
});

test('旧预合并引用不在且本地没有冲突，不能把异常状态算作冲突或已经通过',async t=>{
  const f=fixture(t);
  for(const mergeable of [false,null,true]){
    f.rows([f.pr({baseSha:f.initial,mergeable})]);
    assert.equal((await f.run()).state,'MOVED');
  }
  assert.equal(f.count(),0);
});

test('信封、权限、任务绑定和过期检查不能转换为删除或创建操作',async t=>{
  const {command,handler,root,ref,head,tip,count}=fixture(t);
  for(const patch of [{approved:[true]},{workerKey:'other'},{finished:false},{branchTask:''},{op:'DELETE'},{event:42},
    {heads:['bad']},{op:'UNKNOWN'},{op:'CHECK'},{branchTask:null},{login:'user/path'},{rounds:[]}]){
    const c=command('PROPOSE');
    Object.assign(c.payload,patch);
    assert.equal(await handler(c),undefined);
  }
  const expired=command('PROPOSE');
  expired.expiresAt=expired.createdAt;
  assert.equal(await handler(expired),undefined);
  await assert.rejects(executeCleanup(root,command('PROPOSE')));
  for(const patch of [{branchTask:randomUUID()},{task:randomUUID()},{login:'wrong'}]){
    const c=command('PROPOSE');
    Object.assign(c.payload,patch);
    await assert.rejects(executeProposal(root,c));
  }
  assert.deepEqual((await executeProposal(root,command('PROPOSE'),()=>true)).results,[{state:'ERROR',number:0}]);
  assert.equal(count(),0);
  assert.equal(tip(ref),head);
});

function indentFixture(t){
  const source=[
    'class Job {','    void process() {','        setup();','        open();','        first();',
    '        run();','        next();','        save();','        close();','    }','}',''
  ].join('\n');
  const work=source.replace(/^        /gm,'            ')
    .replace('        setup();','    try {\n            setup();')
    .replace('            close();','            close();\n        } finally { finish(); }');
  return fixture(t,{indent:true,base:source,task:work,develop:source.replace('run();','run();\n        check();')});
}

test('原候选经复演后才能认领专用提审分支的追加合入，禁止冒用普通分支或伪造候选',async t=>{
  const f=indentFixture(t);
  const {head,base,tip,ref,update}=f;
  assert.deepEqual(await f.run('PROPOSE'),{state:'OPEN',number:31});
  const candidate=tip(ref+'-review');
  const sync=followupCommit(f,candidate,candidate,base);
  const mergedHead=followupCommit(f,base,sync),mergeCommit=followupCommit(f,mergedHead,base,mergedHead);
  const pr=mergedProposal(f,mergedHead,mergeCommit,true);
  const expected={state:'MERGED',number:31,mergedHead,mergeCommit};
  assert.deepEqual(await f.run(),expected);
  assert.equal((await f.run('PROPOSE')).state,'MOVED');
  update(ref,mergedHead);
  assert.notEqual((await f.run()).state,'MERGED');
  update(ref);
  update(ref+'-review');
  assert.deepEqual(await f.run(),expected);
  f.rows([pr,{...pr,head:f.name,number:32}]);
  assert.notEqual((await f.run()).state,'MERGED');
  for(const fake of [head,followupCommit(f,base,head,base)]){
    const next=followupCommit(f,candidate,fake);
    mergedProposal(f,next,followupCommit(f,next,base,next),true);
    assert.notEqual((await f.run()).state,'MERGED');
  }
  assert.equal(f.count(),1);
});

test('专用提审分支按复验后的候选和当前 develop 推导冲突，拒绝调换候选',async t=>{
  const f=indentFixture(t);
  const {git,remote,run,tip,ref,base,head,update,target,rows,pr,name}=f;
  assert.deepEqual(await run('PROPOSE'),{state:'OPEN',number:31});
  const candidate=tip(ref+'-review');
  // 旧任务提交从未包含 check。新冲突发生于第一次提审合入的 check 和最新 develop 之间。
  const original=git('seed','show','HEAD:Job.java');
  writeFileSync(join(f.root,'seed','Job.java'),original.replace('check();','verify();')+'\n');
  git('seed','commit','-am','next');
  git('seed','push','../'+remote,'develop');
  const current=tip(target);
  assert.notEqual(current,base);
  rows([pr({head:name+'-review',sha:candidate,mergeable:false})]);
  const open=rework(f,8);
  const scope=await open();
  const text=readFileSync(join(scope.repos[0].dir,'Job.java'),'utf8');
  assert.match(text,/<<<<<<<[\s\S]*check\(\);[\s\S]*=======[\s\S]*verify\(\);[\s\S]*>>>>>>>/);
  assert.equal(scope.repos[0].base,current);
  assert.equal(scope.repos[0].before,head);
  update(ref+'-review',base);
  rows([pr({head:name+'-review',sha:base,mergeable:false})]);
  await assert.rejects(open(),/原合并申请/);
  assert.equal(tip(ref),head);
  assert.equal(tip(target),current);
});

test('缩进冲突只新建核准的提审分支，合并且两条分支均删除后复核 PR 原件',async t=>{
  const f=indentFixture(t);
  const {git,remote,run,tip,count,ref,base,head,update,target,rows,pr,name}=f;
  const alt=ref+'-review';
  assert.equal((await run()).state,'CONFLICT');
  assert.equal(tip(alt),'');
  assert.deepEqual(await run('PROPOSE'),{state:'OPEN',number:31});
  const checked=tip(alt);
  assert.ok(checked);
  assert.equal(git(remote,'log','-1','--format=%P',checked),head+' '+base);
  assert.equal(tip(ref),head);
  assert.equal(tip(target),base);
  assert.equal((await run('PROPOSE')).state,'OPEN');
  assert.equal(count(),1);
  const advanced=git(remote,'commit-tree',git(remote,'rev-parse',head+'^{tree}'),'-p',head,'-m','follow-up');
  update(ref,advanced);
  const evaluate=async op=>{
    const c=f.command(op);
    c.payload.heads=[advanced];
    return (await f.handler(c)).results[0];
  };
  rows([pr({follow:true,head:name+'-review'})]);
  assert.equal((await evaluate('INSPECT')).state,'MOVED');
  assert.equal(tip(alt),checked);
  assert.deepEqual(await evaluate('PROPOSE'),{state:'OPEN',number:31});
  const revised=tip(alt);
  assert.equal(git(remote,'log','-1','--format=%P',revised),advanced+' '+base+' '+checked);
  assert.equal(tip(ref),advanced);
  assert.equal(tip(target),base);
  update(target,revised);
  update('refs/pull/31/head',revised);
  update(alt);
  update(ref);
  const merged={head:name+'-review',state:'closed',merged_at:'2026-01-21T12:00:00Z',merge_commit_sha:revised};
  rows([pr({...merged,sha:revised})]);
  assert.deepEqual(await evaluate('INSPECT'),{state:'MERGED',number:31});
  update('refs/pull/31/head',base);
  rows([pr({...merged,sha:base})]);
  assert.equal((await evaluate('INSPECT')).state,'MOVED');
  assert.equal(count(),1);
});

test('原任务未合并沿用旧分支，合并后在同一业务任务下用新分支和独立基线',async t=>{
  const {root,task,name,ref,pin,base,head,repo,command,tip,update}=fixture(t);
  const workspace=join(root,'business');
  mkdirSync(workspace);
  let event=300;
  const prepare=(branchTask,branch,heads,owner=task)=>{
    const job={rule:{},context:{events:[{id:'steer-'+(++event)}]},development:{
      task:owner,step:2,attempt:1,config:{key:24,type:'rd.develop'},githubDelivery:true,
      repositories:[{kind:'code',path:repo,branch}],branchPolicy:{
        skill:'@role/steer-branch-management',version:'1',branchTask,heads}}};
    return prepareGithub({...isolate(workspace,job),home:root},job);
  };
  const old=await prepare(task,'main',[[head,head]]);
  assert.equal(old.repos[0].before,head);
  assert.equal(old.repos[0].ref,ref);
  const first=readFileSync(pin,'utf8');
  update(ref);
  const fresh=randomUUID();
  await assert.rejects(prepare(fresh,'main'),/develop/);
  await assert.rejects(prepare('../bad','develop'),/身份/);
  await assert.rejects(prepare(fresh,'develop',[[head,head]]),/旧分支/);
  const next=await prepare(fresh,'develop');
  assert.equal(next.task,task);
  assert.equal(next.repos[0].before,base);
  assert.equal(next.repos[0].ref,ref.replace(task,fresh));
  assert.equal(tip(ref),'');
  assert.equal(tip(next.repos[0].ref),base);
  assert.equal(readFileSync(pin,'utf8'),first);
  const switched=JSON.parse(readFileSync(pin.replace(task,fresh),'utf8'));
  assert.deepEqual(switched,[{task,prefix:'code/'+repo,branch:'develop',head:base}]);
  await assert.rejects(prepare(fresh,'develop',[[base,base]],randomUUID()),/清单已变化/);
  const current=await prepare(fresh,'develop',[[base,base]]);
  assert.equal(current.repos[0].before,base);
  const inspect=command();
  inspect.payload.branchTask=fresh;
  inspect.payload.heads=[base];
  inspect.payload.repositories[0].branch='develop';
  assert.deepEqual((await executeProposal(root,inspect)).results,[{state:'UNCHANGED',number:0}]);
});

test('部分合入后只给已合并仓库开新分支，其余旧申请按新回执接续，拒绝错位、合并和删除竞争',async t=>{
  const {root,task,repo,git,ref,tip,head,update,pin,base,initial,command,pr,rows,count}=fixture(t);
  const branchTask=randomUUID(),workspace=join(root,'business');
  const repositories=[{kind:'code',path:repo,branch:'develop'},{kind:'docs',path:'team/books',branch:'develop'}];
  const continuations=[{branchTask:task,head},null],books='team/books.git';
  mkdirSync(workspace);
  git('','clone','--bare','seed',books);
  const source=[{prefix:'code/'+repo,branch:'main',head:initial},{prefix:'docs/team/books',branch:'main',head:initial}];
  let event=100;
  const prepare=(items=continuations,heads,owner=task)=>{
    const job={rule:{},context:{events:[{id:'steer-'+(++event)}]},development:{
      task:owner,step:2,attempt:1,config:{key:24,type:'rd.develop'},githubDelivery:true,
      repositories,branchPolicy:{skill:'@role/steer-branch-management',version:'1',branchTask,heads,continuations:items}}};
    return prepareGithub({...isolate(workspace,job),home:root},job);
  };
  await assert.rejects(prepare(),/原任务或仓库/);
  writeFileSync(pin,JSON.stringify([...source].reverse()));
  await assert.rejects(prepare(),/原任务或仓库/);
  writeFileSync(pin,JSON.stringify(source));
  await assert.rejects(prepare(continuations,undefined,randomUUID()),/原任务或仓库/);
  await assert.rejects(prepare([null,continuations[0]]),/派单版本/);
  await assert.rejects(prepare([{branchTask,head},null]),/身份/);
  await assert.rejects(prepare([{branchTask:task,head:initial},null]),/派单版本/);
  const scope=await prepare();
  const [code,docs]=scope.repos;
  assert.equal(code.ref,ref);
  assert.equal(code.before,head);
  assert.equal(docs.ref,'refs/heads/steer/'+branchTask+'/docs');
  assert.equal(git(books,'rev-parse',docs.ref),base);
  assert.equal(tip(ref.replace(task,branchTask)),'');
  assert.deepEqual(JSON.parse(readFileSync(pin)),source);
  docs.after=docs.before;
  code.after=await workerGit(code,'commit-tree',await workerGit(code,'rev-parse',head+'^{tree}'),'-p',head,'-m','next');
  rows([pr({state:'closed',merged_at:'2026-01-01T00:00:00Z',merge_commit_sha:base})]);
  await assert.rejects(publish(scope),/续用分支/);
  assert.equal(tip(ref),head);
  rows([pr({follow:true})]);
  await publish(scope);
  assert.equal(tip(ref),code.after);
  const heads=[[head,code.after],[base,base]];
  const next=await prepare(continuations,heads);
  assert.equal(next.repos[0].before,code.after);
  await assert.rejects(prepare([null,null],heads),/清单已变化/);
  const c=command('PROPOSE');
  Object.assign(c.payload,{branchTask,repositories,heads:[code.after,base]});
  await assert.rejects(executeProposal(root,c));
  c.payload.continuations=continuations;
  assert.deepEqual((await executeProposal(root,c)).results,
    [{state:'OPEN',number:31},{state:'UNCHANGED',number:0}]);
  assert.equal(count(),0);
  update(ref);
  await assert.rejects(prepare(continuations,heads),/派单版本/);
  assert.equal(tip(ref),'');
});

test('开发分支快进后检查预合并父链，旧基准不掩盖冲突，也不重发申请',async t=>{
  const {run,rows,pr,initial,head,git,remote,update,count}=fixture(t);
  const tree=git(remote,'rev-parse',head+'^{tree}');
  const previous=git(remote,'commit-tree',tree,'-p',initial,'-p',head,'-m','old preview');
  rows([pr({baseSha:initial,merge_commit_sha:previous})]);
  assert.equal((await run()).state,'MOVED');
  update('refs/pull/31/merge',previous);
  assert.deepEqual(await run(),{state:'OPEN',number:31});
  const other=git(remote,'commit-tree',tree,'-p',head,'-p',initial,'-m','wrong preview');
  update('refs/pull/31/merge',other);
  rows([pr({baseSha:initial,merge_commit_sha:other})]);
  assert.equal((await run()).state,'MOVED');
  assert.equal(count(),0);
});

test('旧申请显示可合并时仍检查实际 develop 的新冲突',async t=>{
  const {run,rows,pr,initial,head,git,remote,update,count}=fixture(t,{develop:'other change\n'});
  const tree=git(remote,'rev-parse',head+'^{tree}');
  const previous=git(remote,'commit-tree',tree,'-p',initial,'-p',head,'-m','preview');
  update('refs/pull/31/merge',previous);
  rows([pr({baseSha:initial,merge_commit_sha:previous})]);
  assert.deepEqual(await run(),{state:'CONFLICT',number:31});
  assert.equal(count(),0);
});

for(const conflict of [true,false]){
  test('接口清空预合并但旧引用仍在，核对父链及实测冲突 '+conflict,async t=>{
    const {run,rows,pr,initial,head,git,remote,update,count}=fixture(t,conflict?{develop:'other change\n'}:{});
    const tree=git(remote,'rev-parse',head+'^{tree}');
    const prior=git(remote,'commit-tree',tree,'-p',initial,'-p',head,'-m','previous preview');
    update('refs/pull/31/merge',prior);
    for(const mergeable of [false,null]){
      rows([pr({baseSha:initial,merge_commit_sha:null,mergeable})]);
      assert.deepEqual(await run(),conflict?{state:'CONFLICT',number:31}:{state:'MOVED',number:0});
    }
    rows([pr({baseSha:initial,merge_commit_sha:null,mergeable:true})]);
    assert.equal((await run()).state,'MOVED');
    update('refs/pull/31/merge',git(remote,'commit-tree',tree,'-p',head,'-p',initial,'-m','wrong'));
    rows([pr({baseSha:initial,merge_commit_sha:null,mergeable:false})]);
    assert.equal((await run()).state,'MOVED');
    assert.equal(count(),0);
  });
}

test('申请仍记录旧基准但 GitHub 已重建预合并，逐一核对两端和合并树',async t=>{
  const {run,rows,pr,initial,base,head,git,remote,update,count}=fixture(t);
  const valid=git(remote,'merge-tree','--write-tree',base,head);
  const preview=async(tree,first,second)=>{
    const sha=git(remote,'commit-tree',tree,'-p',first,'-p',second,'-m','preview');
    update('refs/pull/31/merge',sha);
    rows([pr({baseSha:initial,merge_commit_sha:sha})]);
    return run();
  };
  assert.deepEqual(await preview(valid,base,head),{state:'OPEN',number:31});
  assert.equal((await preview(git(remote,'rev-parse',head+'^{tree}'),base,head)).state,'MOVED');
  assert.equal((await preview(valid,base,initial)).state,'MOVED');
  assert.equal((await preview(valid,head,base)).state,'MOVED');
  assert.equal(count(),0);
});
