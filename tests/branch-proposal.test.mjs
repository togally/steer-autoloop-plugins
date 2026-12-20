import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,realpathSync,existsSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {cleanupHandler,executeCleanup,executeProposal} from '../steer-engine-management/branch-cleanup.mjs';
import {isolate,prepareGithub} from '../steer-engine-management/development-work.mjs';
import {git as workerGit,publish} from '../steer-engine-management/development-github.mjs';
import {workerMqttHub} from '../steer-engine-management/worker-mqtt-hub.mjs';
import {workerTopics} from '../steer-engine-management/worker-mqtt-transport.mjs';

function fixture(t,options={}){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'proposal-'))),path=process.env.PATH;
  const real=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  t.after(()=>{process.env.PATH=path;rmSync(root,{recursive:true,force:true});});
  const task=randomUUID(),branchTask=options.revision?randomUUID():task,name='steer/'+branchTask+'/code';
  const remote='team/catalog.git',repo='team/catalog',target='refs/heads/develop',ref='refs/heads/'+name;
  const git=(dir,...args)=>execFileSync(real,['-C',join(root,dir),'-c','user.name=Test','-c','user.email=test@example.org',...args],
    {encoding:'utf8',stdio:'pipe'}).trim();
  const edit=(f,text)=>{
    writeFileSync(join(root,'seed',f),text);
    git('seed','add',f);
    git('seed','commit','-m','fixture');
    return git('seed','rev-parse','HEAD');
  };
  mkdirSync(join(root,'team'));
  git('','init','-b','develop','seed');
  const file=options.indent?'Job.java':'app.ts';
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
  const repositories=[{kind:'code',path:repo,branch:options.revision?'develop':'main'}];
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
  writeFileSync(pin,JSON.stringify([{prefix:'code/'+repo,head:initial,branch:repositories[0].branch,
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
    ' all.push({...'+JSON.stringify(pr({})) +',head,sha});fs.writeFileSync(data.status,JSON.stringify(all));',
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
    [[pr({draft:true})],'DRAFT'],[[pr({state:'closed'})],'CLOSED'],[[pr({mergeable:false})],'CONFLICT'],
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

test('历史提交已在最新树内时跳过',async t=>{
  const a=fixture(t,{develop:'changed\n'});
  assert.notEqual(a.head,a.base);
  assert.deepEqual(await a.run('PROPOSE'),{state:'UNCHANGED',number:0});
  assert.equal(a.count(),0);
});

test('真实冲突不创建申请',async t=>{
  const b=fixture(t,{develop:'different\n'});
  assert.deepEqual(await b.run('PROPOSE'),{state:'CONFLICT',number:0});
  assert.equal(b.count(),0);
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

test('缩进冲突只新建核准的提审分支，合并且两条分支均删除后复核 PR 原件',async t=>{
  const source=[
    'class Job {','    void process() {','        setup();','        open();','        first();',
    '        run();','        next();','        save();','        close();','    }','}',''
  ].join('\n');
  const work=source.replace(/^        /gm,'            ')
    .replace('        setup();','    try {\n            setup();')
    .replace('            close();','            close();\n        } finally { finish(); }');
  const f=fixture(t,{indent:true,base:source,task:work,develop:source.replace('run();','run();\n        check();')});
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
