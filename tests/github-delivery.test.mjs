import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {isolate,prepareGithub,deliver} from '../steer-engine-management/development-work.mjs';
import {deliverRun,preparationFailure,recoverRun} from '../steer-engine-management/worker-mqtt-bridge.mjs';
import {BranchConflictError} from '../steer-engine-management/development-github.mjs';
import {amendAgent} from '../steer-engine-management/agent-config.mjs';

test('Astra 新推理档位与旧模型隔离',()=>{
  const patch={model:'gpt-6.3-astra',effort:'persistent',name:'test',agentKey:'steer-1',workerKey:'w',
    implementation:'codex',maxActive:1,createIfMissing:true};
  assert.equal(amendAgent({agents:{}},patch).agents['steer-1'].effort,'persistent');
  assert.throws(()=>amendAgent({agents:{}},{...patch,model:'gpt-6.2-sol'}));
});

test('普通交付与返工逐次核对取消，新增 SQL 复读最新主线，不误拦无关变更',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-guard-')));
  const saved=process.env.PATH,real=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  t.after(()=>{process.env.PATH=saved;rmSync(root,{recursive:true,force:true});});
  const git=(...args)=>execFileSync(real,['-C',root,'-c','user.name=Test','-c','user.email=dev@example.org',...args],
    {encoding:'utf8',stdio:'pipe'}).trim();
  const repo={kind:'code',branch:'develop',path:'other/catalog'};
  const bare=repo.path+'.git',pushes=join(root,'pushes'),offline=join(root,'offline');
  git('init','-b',repo.branch,'seed');
  writeFileSync(join(root,'seed','a.txt'),'seed');
  git('-C','seed','add','.');
  git('-C','seed','commit','-m','seed');
  git('clone','--bare','seed',bare);
  writeFileSync(join(root,'gh'),'#!/bin/sh\n[ "$4" = user ] && echo fixture\n',{mode:0o700});
  writeFileSync(join(root,'git'),[
    '#!/bin/sh','export GIT_ALLOW_PROTOCOL=file',
    'case " $* " in *" push "*) if [ -f "'+offline+'" ]; then',
    'echo push >> "'+pushes+'"; echo "Connection reset" >&2; exit 1; fi ;; esac',
    'exec "'+real+'" -c "url.file://'+root+'/.insteadOf=https://github.com/" "$@"',''
  ].join('\n'),{mode:0o700});
  process.env.PATH=root+':'+saved;
  const open=async checkBranchWrite=>{
    const job={rule:{},context:{events:[{id:'steer-123'}]},development:{
      task:randomUUID(),step:0,attempt:1,previous:[],githubDelivery:true,repositories:[repo],
      branchPolicy:{skill:'@role/steer-branch-management',version:'1'},config:{type:'rd.develop',key:8}}};
    const scope=await prepareGithub({...isolate(root,job),home:root,draftWorker:{checkBranchWrite}},job);
    return scope;
  };
  const send=(scope,path,rpc)=>{
    const name=scope.repos[0].prefix+'/'+path,content='select 1;\n';
    mkdirSync(dirname(join(scope.cwd,name)),{recursive:true});
    writeFileSync(join(scope.cwd,name),content);
    const files=[{name,sha256:createHash('sha256').update(content).digest('hex')}];
    writeFileSync(join(scope.cwd,scope.name),JSON.stringify({files,task:scope.task,event:scope.event,evidence:'已核对本次交付原文与测试'}));
    return deliverRun(rpc,17,scope,{summary:'本轮核验已完成'},new AbortController().signal,new AbortController().signal);
  };
  await assert.rejects(open(()=>{throw Error('取消建分支');}),/取消建分支/);
  assert.equal(git('-C',bare,'for-each-ref','refs/heads/steer/'),'');
  for(const repair of [false,true]){
    const scope=await open();
    if(repair)scope.input.repair={deadline:Date.now()+60000};
    writeFileSync(offline,'1');writeFileSync(pushes,'');
    let calls=0;
    const rpc={request:async packet=>{
      assert.match(packet.path,/capacity=0&running=17&wait=0/);
      return {status:200,payload:{cancel:++calls===3?[17]:[]}};
    }};
    await assert.rejects(send(scope,'service.ts',rpc),/已暂停交付/);
    assert.equal(calls,3);
    assert.equal(readFileSync(pushes,'utf8'),'push\n');
    assert.equal(git('-C',bare,'rev-parse',scope.repos[0].ref),scope.repos[0].before);
    rmSync(offline);
  }
  const dir='src/main/resources/db/migration/';
  const advance=name=>{
    mkdirSync(dirname(join(root,'seed',name)),{recursive:true});
    writeFileSync(join(root,'seed',name),'update');
    git('-C','seed','add','.');
    git('-C','seed','commit','-m','parallel change');
    git('-C','seed','push',join(root,bare),repo.branch);
  };
  const run=async conflict=>{
    const scope=await open();
    advance(conflict?dir+'V8__upstream.sql':'a.txt');
    const reply=send(scope,dir+'sub/V0'+(conflict?8:9)+'_0__feature.sql',
      {request:async()=>({status:200,payload:{cancel:[]}})});
    if(conflict){
      await assert.rejects(reply,/主线已占用数据库迁移版本 V8/);
      assert.equal(git('-C',bare,'rev-parse',scope.repos[0].ref),scope.repos[0].before);
    }else{
      const proof=await reply;
      assert.equal(git('-C',bare,'rev-parse',scope.repos[0].ref),JSON.parse(proof.output).github[0][1]);
    }
  };
  await run(true);
  await run(false);
  // 远端在第一次写入时前进，断线后的第二次写入必须从最新基准重新判断。
  const retry=await open();
  writeFileSync(offline,'1');writeFileSync(pushes,'');
  let requests=0;
  await assert.rejects(send(retry,dir+'V10__feature.sql',{request:async()=>{
    if(++requests===2)advance(dir+'sub/V10__parallel.sql');
    return {status:200,payload:{cancel:[]}};
  }}),/主线已占用数据库迁移版本 V10/);
  assert.equal(readFileSync(pushes,'utf8'),'push\n');
  assert.equal(git('-C',bare,'rev-parse',retry.repos[0].ref),retry.repos[0].before);
});

test('真实 Git 分仓交付、换机接续、空变更、冲突、未声明修改与失败恢复',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-git-')));
  const path=process.env.PATH, real=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  t.after(()=>{process.env.PATH=path;rmSync(root,{recursive:true,force:true})});
  const git=(cwd,...args)=>execFileSync(real,['-C',cwd,'-c','user.name=Test','-c','user.email=test@example.org',...args],
    {encoding:'utf8',stdio:'pipe'}).trim();
  // 测试专用传输适配器。生产模块始终生成固定的 github.com HTTPS URL。
  writeFileSync(join(root,'git'),`#!/bin/sh
export GIT_ALLOW_PROTOCOL=file
exec "${real}" -c "url.file://${root}/.insteadOf=https://github.com/" "$@"
`,{mode:0o700});
  writeFileSync(join(root,'gh'),`#!/bin/sh
case "$4" in
  repos/team/denied) exit 1 ;;
  repos/*) printf '%s\\ttrue\\ttrue\\tfalse\\n' "\${4#repos/}" ;;
  user) echo test ;;
  *) exit 1 ;;
esac
`,{mode:0o700});
  process.env.PATH=root+':'+path;
  const task=randomUUID();
  const repositories=[{kind:'code',path:'team/api',branch:'develop'},
    {kind:'code',path:'team/web',branch:'release/check'},{kind:'docs',path:'team/spec',branch:'main'}];
  for(const r of repositories){
    const dest=join(root,r.path+'.git'), temp=mkdtempSync(join(root,'seed-'));
    git(temp,'init','-b',r.branch);
    writeFileSync(join(temp,'base.txt'),r.path);
    writeFileSync(join(temp,'.gitignore'),'private.txt\n');
    git(temp,'add','.');git(temp,'commit','-m','seed');
    mkdirSync(dirname(dest),{recursive:true});
    git(temp,'clone','--bare',temp,dest);
  }
  const open=async (event,previous=[],repos=repositories,branchPolicy,taskId=task)=>{
    const job={rule:{},context:{events:[{id:'steer-'+event}]},development:{task:taskId,branchPolicy,step:previous.length,attempt:1,
      config:{instruction:'验收',type:'rd.develop'},previous,githubDelivery:true,repositories:repos}};
    return prepareGithub({...isolate(mkdtempSync(join(root,'worker-')),job),home:root},job);
  };
  const finish=(scope,changes)=>{
    const files=Object.entries(changes).map(([name,text])=>{
      writeFileSync(join(scope.cwd,name),text);
      return {name,sha256:createHash('sha256').update(text).digest('hex')};
    });
    writeFileSync(join(scope.cwd,scope.name),JSON.stringify({files,evidence:'检查改动和分支的实际结果',task:scope.task,event:scope.event}));
    return deliver(scope,'交付完成',async()=>{});
  };
  await assert.rejects(open('100',[],[{...repositories[0],path:'team/../bad'}]),/清单|无效/);
  await assert.rejects(open('100',[],[{...repositories[0],path:'team/denied'}]),/权限/);
  const managed=randomUUID(), policy={skill:'@role/steer-branch-management',version:'1.0.0'};
  // 首轮报告已入任务分支。新事件不能凭同一步骤放行，核验后的回执才能接续。
  const review=randomUUID(), docs=[repositories[2]];
  // 用原轮只读交接恢复到一个独立工作区。原索引即使已部分暂存，也不能漏掉清单外修改。
  const delivery=randomUUID(),base=mkdtempSync(join(root,'same-node-')),one=[repositories[0]];
  const restoreJob=attempt=>({run:20,token:'token',rule:{},context:{events:[{id:'steer-'+(800+attempt)}]},
    development:{githubDelivery:true,task:delivery,repositories:one,previous:[],ledger:[],config:{type:'rd.develop'},
      step:0,attempt,handoff:{version:'1'},branchPolicy:policy}});
  const job=restoreJob(1);
  const source=await prepareGithub({...isolate(base,job),home:root},job);
  const extra=join(source.repos[0].dir,'Unlisted.swift');
  writeFileSync(extra,'unknown');
  const output='code/team/api/App.swift',content='import Foundation';
  writeFileSync(join(source.cwd,output),content);
  writeFileSync(join(source.cwd,source.name),JSON.stringify({task:delivery,event:'801',handoff:[],outcome:'completed',
    evidence:'已在隔离环境核对原场景',files:[{name:output,sha256:createHash('sha256').update(content).digest('hex')}]}));
  await assert.rejects(deliver(source,'原轮次',async()=>{}),/未列入/);
  const recoveryJob=restoreJob(2);
  const head=source.repos[0].before;
  Object.assign(recoveryJob.development,{deliveryOnly:'801',handoff:{version:'1',resumeFrom:'801'},
    branchPolicy:{skill:'@role/steer-delivery-recovery',version:'1',heads:[[head,head]]}});
  const replay=async(cancel=[])=>{
    const copy=structuredClone(recoveryJob),scope=await prepareGithub({...isolate(base,copy),home:root},copy);
    let proof;
    const rpc={request:async packet=>{
      if(packet.proof)proof=packet.proof;
      return {status:200,payload:{cancel,job:null}};
    }};
    await recoverRun(rpc,copy,scope,new AbortController().signal);
    return JSON.parse(proof.output);
  };
  await assert.rejects(replay(),/未列入/);
  rmSync(extra);
  const cache=join(source.repos[0].dir,'cache');
  mkdirSync(cache);
  writeFileSync(join(cache,'modules.timestamp'),'');
  await assert.rejects(replay([20]),/暂停交付/);
  writeFileSync(join(source.cwd,output),'changed');
  await assert.rejects(replay(),/归档/);
  writeFileSync(join(source.cwd,output),content);
  const restored=await replay();
  assert.equal(restored.recoveredFrom,'801');
  assert.equal(restored.outcome,'completed');
  assert.equal(restored.excludedCaches,1);
  assert.equal(restored.files.length,1);
  assert.equal(restored.files[0].content,content);
  await assert.rejects(replay(),BranchConflictError);
  const initialReview=await open('121',[],docs,policy,review);
  const report=await finish(initialReview,{'docs/team/spec/review.md':'revise'});
  const delivered=JSON.parse(report.output).github;
  const stale={...policy,heads:delivered.map(([before])=>[before,before])};
  await assert.rejects(open('122',[],docs,stale,review),BranchConflictError);
  const reviewRetry=await open('123',[],docs,{...policy,heads:delivered},review);
  assert.equal(reviewRetry.repos[0].before,delivered[0][1]);
  assert.equal(readFileSync(join(reviewRetry.cwd,'docs/team/spec/review.md'),'utf8'),'revise');
  const start=await open('111',[],repositories,policy,managed);
  const original=start.repos.map(r=>[r.before,r.before]);
  for(const [i,r] of repositories.entries()){
    assert.equal(git(join(root,r.path+'.git'),'rev-parse','steer/'+managed+'/'+r.kind),original[i][0]);
  }
  const api=join(root,'team/api.git');
  const clone=mkdtempSync(join(root,'upstream-'));
  git(clone,'clone',api,'.');
  writeFileSync(join(clone,'progress.txt'),'upstream');
  git(clone,'add','.');git(clone,'commit','-m','upstream');git(clone,'push');
  const resume=await open('112',[],repositories,policy,managed);
  assert.equal(resume.repos[0].before,original[0][0]);
  const legacy=await open('113',[],repositories,{...policy,heads:original},randomUUID());
  assert.equal(legacy.repos[0].before,original[0][0]);
  const sync={...policy,heads:original,skill:'@role/steer-branch-integration'};
  const merged=await open('114',[],repositories,sync,managed);
  assert.equal(readFileSync(join(merged.cwd,'code/team/api/progress.txt'),'utf8'),'upstream');
  const checked=await finish(merged,{'check.txt':'verified'});
  const heads=JSON.parse(checked.output).github;
  assert.equal(git(api,'rev-parse',heads[0][1]+'^2'),git(api,'rev-parse','develop'));
  const synced=await open('117',[],repositories,{...sync,heads},managed);
  synced.input.config.key=46;
  await assert.rejects(finish(synced,{'check.txt':'verified'}),/提审需要/);
  const conflict=await open('118',[],repositories,{...policy,heads},managed);
  const changed=await finish(conflict,{'code/team/api/progress.txt':'task'});
  writeFileSync(join(clone,'progress.txt'),'external');
  git(clone,'commit','-am','change');git(clone,'push');
  const next=JSON.parse(changed.output).github;
  await assert.rejects(open('119',[],repositories,{...sync,heads:next},managed),/集成冲突/);
  assert.equal(git(api,'rev-parse','steer/'+managed+'/code'),next[0][1]);
  git(api,'update-ref','refs/heads/steer/'+managed+'/code',original[0][0]);
  await assert.rejects(open('115',[],repositories,{...policy,heads},managed),BranchConflictError);
  assert.equal(git(api,'rev-parse','steer/'+managed+'/code'),original[0][0]);
  await assert.rejects(open('116',[],repositories,{...policy,heads},randomUUID()),/缺失/);
  const first=await open('101');
  const changes={'code/team/api/api.js':'api','code/team/web/web.js':'web','docs/team/spec/spec.md':'spec'};
  const proof=await finish(first,changes);
  const states=JSON.parse(proof.output).github;
  for(const [i,r] of repositories.entries()){
    const repo=join(root,r.path+'.git'), ref='steer/'+task+'/'+r.kind;
    assert.equal(git(repo,'rev-parse',r.branch),states[i][0]);
    assert.equal(git(repo,'rev-parse',ref),states[i][1]);
    assert.equal(git(repo,'diff','--name-only',r.branch,ref),Object.values(changes)[i]+(i===2?'.md':'.js'));
  }
  const second=await open('102',[proof]);
  assert.equal(readFileSync(join(second.cwd,'docs/team/spec/spec.md'),'utf8'),'spec');
  const noop=await finish(second,{'check.txt':'verified'});
  assert.ok(JSON.parse(noop.output).github.every(([a,b])=>a===b));
  const wrong=await open('103',[proof]);
  await assert.rejects(finish(wrong,{'docs/team/spec/app.java':'code'}),/不匹配/);
  const dirty=await open('104',[proof]);
  writeFileSync(join(dirty.cwd,'code/team/api/extra.js'),'not listed');
  await assert.rejects(finish(dirty,{'check.txt':'ok'}),/未列入/);
  const ignored=await open('105',[proof]);
  await assert.rejects(finish(ignored,{'code/team/api/private.txt':'ignored'}),/忽略/);
  const race=await open('106',[proof]);
  const moved=await open('107',[proof]);
  await finish(moved,{'docs/team/spec/spec.md':'next'});
  await assert.rejects(finish(race,{'code/team/api/api.js':'next','docs/team/spec/spec.md':'late'}),/已推送.*远端/);
  const retry=await open('108',[proof]);
  const retried=await finish(retry,{'code/team/api/api.js':'next','docs/team/spec/spec.md':'late'});
  const [[a,b],,[c,d]]=JSON.parse(retried.output).github;
  assert.equal(a,b);assert.notEqual(c,d);
});

test('Skill 核验只返回指定目录和登记项的摘要，拒绝软链接和越界',async t=>{
  const {inspectSkills}=await import('../steer-engine-management/worker-runtime.mjs');
  const {symlinkSync}=await import('node:fs');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-skills-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,'rd','.agents','skills');
  mkdirSync(join(path,'local'),{recursive:true});
  writeFileSync(join(path,'local','SKILL.md'),'private manual');
  symlinkSync(join(path,'local'),join(path,'alias'));
  const directory='~/steer-work/.steer-worker-root/rd';
  const scope={directories:[directory,'/etc'],keys:['local','missing','alias','../local']};
  const result=inspectSkills(root,scope);
  assert.equal(result.length,1);
  assert.equal(result[0].skills.local,createHash('sha256').update('private manual').digest('hex'));
  assert.equal(result[0].skills.alias,'');
  assert.equal(result[0].skills.missing,'');
  assert.equal(JSON.stringify(result).includes('private manual'),false);
  assert.equal(Object.keys(result[0].skills).length,3);
});

test('接入按授权分仓，保留本地和远端 Git 历史，冲突不覆盖',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-migration-')));
  const path=process.env.PATH, real=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  t.after(()=>{process.env.PATH=path;rmSync(root,{recursive:true,force:true})});
  const git=(cwd,...args)=>execFileSync(real,['-C',cwd,'-c','user.name=Test','-c','user.email=test@example.org',...args],
    {encoding:'utf8',stdio:'pipe'}).trim();
  const base=join(root,'work');
  mkdirSync(base);
  git(base,'init','-b','develop');
  writeFileSync(join(base,'src.txt'),'test');
  mkdirSync(join(base,'module'));writeFileSync(join(base,'module','file.txt'),'module');
  git(base,'add','.');git(base,'commit','-m','initial');git(base,'tag','v1');
  git(base,'branch','extra');
  const head=git(base,'rev-parse','HEAD');
  writeFileSync(join(root,'git'),`#!/bin/sh
export GIT_ALLOW_PROTOCOL=file
exec "${real}" -c "url.file://${root}/.insteadOf=https://github.com/" "$@"
`,{mode:0o700});
  writeFileSync(join(root,'gh'),`#!/bin/sh
if [ "$1" = repo ]; then exec "${real}" init --bare "${root}/$3.git"; fi
case "$4" in
  repos/*) printf '%s\\ttrue\\ttrue\\tfalse\\n' "\${4#repos/}" ;;
  user) echo test ;;
  *) exit 1 ;;
esac
`,{mode:0o700});
  process.env.PATH=root+':'+path;
  const task=randomUUID();
  const repositories=[{kind:'code',path:'team/app',branch:'develop'},{kind:'docs',path:'team/spec',branch:'main'}];
  const open=async (key,authorization='确认',source='local:.')=>{
    const job={rule:{},context:{events:[{id:'steer-'+key}]},development:{task,step:1,attempt:1,
      migrationEvent:String(key),config:{key,type:'rd.delivery'},repositories,authorizedAction:true,authorization,
      migration:{sources:[source,''],reuse:false}}};
    return prepareGithub(isolate(base,job),job);
  };
  await assert.rejects(open(40,''),/未经确认/);
  await assert.rejects(open(39,'确认','local:../'),/无效/);
  assert.equal(readFileSync(join((await open(39)).cwd,'code/team/app/src.txt'),'utf8'),'test');
  await assert.rejects(open(39,'确认','module:../bad|local:.'),/目录无效/);
  await assert.rejects(open(39,'确认','module:module|team/app'),/不匹配/);
  repositories[0].path='team/split';
  await open(40);
  await open(42,'确认','module:module|local:.');
  await open(42,'确认','module:module|local:.');
  const split=join(root,'team/split.git');
  assert.equal(git(split,'ls-tree','--name-only','develop'),'file.txt');
  assert.equal(git(split,'rev-list','--count','--all'),'1');
  assert.equal(git(split,'for-each-ref','--format=%(refname)'),'refs/heads/develop');
  repositories[0].path='team/app';
  await open(40);await open(41);
  const moved=await open(42);
  assert.equal(moved.migration.actions[0].refs,3);
  await open(43);
  const target=join(root,'team/app.git');
  for (const ref of ['develop','extra','v1']) assert.equal(git(target,'rev-parse',ref),head);
  assert.equal(git(join(root,'team/spec.git'),'log','-1','--format=%s','main'),'初始化项目文档');
  git(base,'commit','--allow-empty','-m','different');
  await assert.rejects(open(42),/已有不同历史/);
  assert.equal(git(target,'rev-parse','develop'),head);
  writeFileSync(join(base,'.env'),'fixture');git(base,'add','.env');git(base,'commit','-m','private');
  await assert.rejects(open(42),/敏感数据/);
});

test('交付前定位不支持的对照材料和摘要错误，工作区预检不可替代 Worker 验证',async t=>{
  const {spawnSync}=await import('node:child_process');
  const {symlinkSync}=await import('node:fs');
  const {installPreflight}=await import('../steer-engine-management/development-preflight.mjs');
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'steer-preflight-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const scope={cwd,task:randomUUID(),event:'87',input:{handoff:{}},name:'steer-result-3-7.json',
    repos:[{kind:'docs',prefix:'docs/team/spec',method:'NEVER_COPY'}]};
  mkdirSync(join(cwd,'docs/team/spec'),{recursive:true});
  assert.match(installPreflight(scope),/node .steer-check/);
  assert.ok(!readFileSync(join(cwd,'.steer-check.mjs'),'utf8').includes('NEVER_COPY'));
  const entry=name=>({name:'docs/team/spec/'+name,sha256:createHash('sha256').update('原文').digest('hex')});
  const run=files=>{
    writeFileSync(join(cwd,scope.name),JSON.stringify({event:'87',task:scope.task,files,evidence:'已逐字对照并核对原文'}));
    return spawnSync(process.execPath,['.steer-check.mjs'],{cwd,encoding:'utf8'});
  };
  const bad=run([entry('SHA256SUMS'),entry('V0.8至V0.9.diff')]);
  assert.equal(bad.status,1);
  assert.match(bad.stderr,/第 1 项.*txt\n.*第 2 项/);
  assert.doesNotMatch(bad.stderr,/SHA256SUMS/);
  await assert.rejects(deliver(scope,'交付',()=>assert.fail()),/第 1 项.*第 2 项.*未推送/);
  const a=entry('校验表.txt'),b=entry('V0.8至V0.9.diff.txt');
  writeFileSync(join(cwd,a.name),'原文');
  writeFileSync(join(cwd,b.name),'原文');
  assert.equal(run([a,b]).status,0);
  assert.match(run([a,a]).stderr,/重复/);
  assert.match(run([entry('../出界.md')]).stderr,/不支持/);
  assert.match(run([entry('业务.java')]).stderr,/不匹配/);
  symlinkSync(join(cwd,a.name),join(cwd,entry('链接.md').name));
  assert.match(run([entry('链接.md')]).stderr,/不可读/);
  writeFileSync(join(cwd,b.name),'改动');
  assert.match(run([a,b]).stderr,/第 2 项摘要不符/);
  await assert.rejects(deliver(scope,'交付',()=>assert.fail()),/第 2 项摘要不符/);
});

test('交付前核对本轮未解决项、答复、交接顺序和复审依据，保留历史待审标记',async t=>{
  const {spawnSync}=await import('node:child_process');
  const {installPreflight}=await import('../steer-engine-management/development-preflight.mjs');
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'steer-review-check-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const scope={cwd,task:randomUUID(),event:'91',name:'steer-result-2-9.json',repos:[],
    input:{handoff:{},config:{key:50},review:{mode:'verify',items:['核对资料']}},
    readSet:{index:[{event:'44'}]}};
  installPreflight(scope);
  const bytes='V0.8 新增项待审';
  writeFileSync(join(cwd,'核对.md'),bytes);
  const gate={blockers:[],question:'',scope:'范围',source:'来源',exceptions:'限制',acceptance:'验收'};
  const body={detail:'原稿待审状态保留',answers:[{id:1,status:'已修改',reply:'保留原文'}],gate};
  const resolution={request:'仅核实两份原始文稿',change:'原件和变更引用已列出',basis:'对照原稿仍有待审标记',open:['缺少本轮第二份文稿']};
  const handoff=[{event:'44',note:'已阅读交接资料并回查两份原件'}];
  const run=()=>{
    writeFileSync(join(cwd,scope.name),JSON.stringify({event:'91',task:scope.task,files:[
      {name:'核对.md',sha256:createHash('sha256').update(bytes).digest('hex')}],
      evidence:JSON.stringify(body),resolution,handoff}));
    return spawnSync(process.execPath,['.steer-check.mjs'],{cwd,encoding:'utf8'});
  };
  assert.match(run().stderr,/待落实/);
  body.answers[0].status='待落实';
  gate.blockers.push('缺少本轮第二份文稿');
  assert.equal(run().status,0);
  resolution.open=[];gate.blockers=[];body.answers[0].status='已修改';
  assert.equal(run().status,0);
  assert.equal(readFileSync(join(cwd,'核对.md'),'utf8'),bytes);
  delete gate.source;assert.match(run().stderr,/来源/);
  handoff[0].event='42';assert.match(run().stderr,/索引/);
  body.answers[0].id=2;assert.match(run().stderr,/编号/);
});

// 使用临时 Git 远端跑真实检出与制备提交，确保诊断不依赖模型是否遵守提示词。
test('Java 多仓任务只装入所需规范，拒绝报告、旧文件和明确受阻的交付',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-code-')));
  const real=execFileSync('which',['git'],{encoding:'utf8'}).trim(), path=process.env.PATH;
  t.after(()=>{process.env.PATH=path;rmSync(root,{recursive:true,force:true})});
  const git=(...args)=>execFileSync(real,['-C',root,'-c','user.name=Test','-c','user.email=test@example.org',...args],
    {encoding:'utf8',stdio:'pipe'}).trim();
  const seed=join(root,'seed');
  git('init','-b','main',seed);
  writeFileSync(join(seed,'pom.xml'),'<project/>');
  writeFileSync(join(seed,'App.java'),'class App {}');
  git('-C',seed,'add','.');git('-C',seed,'commit','-m','before');
  const before=git('-C',seed,'rev-parse','HEAD');
  git('clone','--bare',seed,'team/api.git');
  writeFileSync(join(root,'git'),'#!/bin/sh\nexport GIT_ALLOW_PROTOCOL=file\nexec "'+real+
    '" -c "url.file://'+root+'/.insteadOf=https://github.com/" "$@"\n',{mode:0o700});
  writeFileSync(join(root,'gh'),'#!/bin/sh\ncase "$4" in repos/*) echo "team/api\ttrue\ttrue\tfalse";; user) echo test;; *) exit 1;; esac\n',{mode:0o700});
  process.env.PATH=root+':'+path;
  const open=async (skill=null,key=8)=>{
    const job={rule:{},context:{events:[{id:'steer-86'}]},development:{task:randomUUID(),
      branchPolicy:{skill:'@role/steer-branch-management',version:'1'},step:15,attempt:4,githubDelivery:true,
      config:{type:'rd.role.server',stepType:key===32?'rd.review':'rd.develop',key,skill},
      repositories:[{kind:'code',path:'team/api',branch:'main'}],codeDelivery:1,javaStandards:true}};
    const scope=await prepareGithub({...isolate(root,job),home:root},job);
    return {scope,job};
  };
  const dir=join(root,'.agents/skills/java-development-standards');
  await assert.rejects(open(),error=>{
    const failure=preparationFailure({handoff:{}},error);
    assert.equal(failure.outcome,'cancelled');
    assert.match(failure.summary,/交付待核对.*java-development-standards/);
    return true;
  });
  mkdirSync(join(dir,'references'),{recursive:true});
  writeFileSync(join(dir,'SKILL.md'),'Java 开发规范');
  await assert.rejects(open(),/references/);
  for(const key of ['coding','api-contracts','database-and-structure','errors-and-security','testing-and-design'])
    writeFileSync(join(dir,'references',key+'.md'),key);
  for(const [skill,key,expected] of [['',8,false],[null,9,false],[null,32,true],[null,8,true]]){
    const {scope,job}=await open(skill,key);
    assert.equal(!!scope.skillHash,expected);
    if(expected){
      assert.equal(job.rule.skill,'java-development-standards');
      const entry=job.rule.prompt.split('列入交付：').at(-1).split('\n')[0];
      assert.ok(entry.startsWith(scope.cwd+'/'));
      assert.equal(readFileSync(join(dirname(entry),'references/coding.md'),'utf8'),'coding');
    }
  }
  for(const [patch,expected] of [[{},true],[{skill:''},false],[{javaStandards:false},false]]){
    const job={rule:{},context:{events:[{id:'steer-98'}]},development:{task:randomUUID(),
      branchPolicy:{skill:'@role/steer-branch-management',version:'1'},step:19,attempt:1,githubDelivery:true,
      config:{type:'rd.role.qa',stepType:'rd.verify',key:10,skill:patch.skill??null},authorizedAction:false,
      handoff:{version:'1'},previous:[],ledger:[],quality:{version:1,kind:'general',due:[],targets:[]},
      repositories:[{kind:'code',path:'team/api',branch:'main'}],javaStandards:patch.javaStandards}};
    const scope=await prepareGithub({...isolate(root,job),home:root},job);
    assert.equal(!!scope.skillHash,expected);
    if(expected){
      const entry=job.rule.prompt.split('列入交付：').at(-1).split('\n')[0];
      assert.equal(job.rule.skill,'java-development-standards');
      assert.ok(entry.startsWith(scope.cwd+'/'));
      assert.equal(readFileSync(join(dirname(entry),'references/testing-and-design.md'),'utf8'),'testing-and-design');
    }
  }
  const send=async (changes,implementation='implemented',preflight=0)=>{
    const {scope}=await open();
    const files=Object.entries(changes).map(([name,content])=>{
      writeFileSync(join(scope.cwd,name),content);
      return {name,sha256:createHash('sha256').update(content).digest('hex')};
    });
    writeFileSync(join(scope.cwd,scope.name),JSON.stringify({event:scope.event,task:scope.task,files,
      evidence:JSON.stringify({implementation,detail:'核对权限、事务和并发验证结果'})}));
    const run=spawnSync(process.execPath,['.steer-check.mjs'],{cwd:scope.cwd,encoding:'utf8'});
    assert.equal(run.status,preflight,run.stderr);
    return deliver(scope,'核对完成',async()=>{});
  };
  const source='code/team/api/App.java';
  await assert.rejects(send({'核对.txt':'验证报告'},'implemented',1),/代码/);
  await assert.rejects(send({[source]:'class App {}','code/team/api/说明.txt':'说明'}),/代码/);
  await assert.rejects(send({[source]:'class B {}'},'blocked'),/受阻/);
  const receipt=JSON.parse((await send({[source]:'class Updated {}'})).output);
  assert.equal(receipt.codeRepository,0);
  assert.equal(receipt.github[0][0],before);
  assert.notEqual(receipt.github[0][1],before);
});

test('代码审查预检要求逐条指派开发岗位',async t=>{
  const {installPreflight}=await import('../steer-engine-management/development-preflight.mjs');
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'steer-code-review-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const task=randomUUID(),event='81',name='steer-result-18-5.json';
  installPreflight({cwd,task,event,name,repos:[],input:{codeReview:1,config:{key:32}}});
  const files=[{name:'审查.md',sha256:createHash('sha256').update('核对').digest('hex')}];
  writeFileSync(join(cwd,'审查.md'),'核对');
  const run=ownerKeys=>{
    const gate={blockers:['接口缺少校验','客户端缺少重试','客户端通知缺少鉴权'],ownerKeys,question:''};
    writeFileSync(join(cwd,name),JSON.stringify({task,event,files,evidence:JSON.stringify({gate})}));
    return spawnSync(process.execPath,['.steer-check.mjs'],{cwd,encoding:'utf8'});
  };
  for(const invalid of [undefined,[8],[8,9,5]])assert.match(run(invalid).stderr,/ownerKeys/);
  assert.equal(run([8,9,9]).status,0);
});

test('预检和最终检查均定位到行，判空不误拦，也不回显敏感内容',async t=>{
  const {spawnSync}=await import('node:child_process');
  const {installPreflight,fileIssue}=await import('../steer-engine-management/development-preflight.mjs');
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'steer-guard-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const scope={cwd,task:randomUUID(),event:'87',input:{},name:'steer-result-3-7.json',
    repos:[{kind:'code',prefix:'code/team/app'}]};
  mkdirSync(join(cwd,'code/team/app'),{recursive:true});
  installPreflight(scope);
  const name='code/team/app/Inbox.java';
  const run=body=>{
    writeFileSync(join(cwd,name),body);
    const files=[{name,sha256:createHash('sha256').update(body).digest('hex')}];
    writeFileSync(join(cwd,scope.name),JSON.stringify({event:'87',task:scope.task,files,evidence:'已在隔离环境核对原代码'}));
    return spawnSync(process.execPath,['.steer-check.mjs'],{cwd,encoding:'utf8'});
  };
  const java='int x = 0;\nString id = secret == null ? null : get(secret);';
  assert.equal(run(java).status,0);
  assert.ok(fileIssue('docs/team/spec/note.md',java,0));
  for(const issue of ['String secret = "example";','password: example','apiKey=example','Bearer example']){
    const body=java+'\n'+issue;
    const local=run(body);
    assert.equal(local.status,1);
    assert.match(local.stderr,/清单第 1 项第 3 行/);
    assert.doesNotMatch(local.stderr,/example|Inbox/);
    await assert.rejects(deliver(scope,'交付',()=>assert.fail()),/清单第 1 项第 3 行.*未推送/);
  }
});
