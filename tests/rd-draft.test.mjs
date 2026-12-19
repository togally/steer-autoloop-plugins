import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,execFile} from 'node:child_process';
import {randomUUID,createHash} from 'node:crypto';
import {existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {promisify} from 'node:util';
import {prepareChecks,validateChecks} from '../steer-engine-management/rd-checks.mjs';
import {configureRepair,prepareRepair} from '../steer-engine-management/rd-repair.mjs';
import {deliver} from '../steer-engine-management/development-work.mjs';
import {preparationFailure} from '../steer-engine-management/worker-mqtt-bridge.mjs';
import {captureInputs,saveWorkDraft,restoreWorkDraft} from '../steer-engine-management/rd-draft.mjs';

function fixture(t,prototype=false){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'steer-rd-draft-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const task=randomUUID(),projectId=randomUUID();
  const worker={engineId:'123',workerKey:'node',clientId:'test-steer-worker-'+'a'.repeat(32)};
  const login='test';
  const kind=prototype?'docs':'code';
  const repo={kind,path:'team/notes',branch:'main'};
  const prefix=kind+'/'+repo.path;
  const ref='refs/heads/steer/'+task+'/'+kind;
  const relative=prototype?'原型/主页.html':'src/Notes.java';
  const git=(dir,meta,...args)=>execFileSync('git',['--git-dir='+meta,'--work-tree='+dir,
    '-c','core.hooksPath=/dev/null','-c','user.name=Test','-c','user.email=test@example.org',...args],
    {cwd:dir,encoding:'utf8',stdio:'pipe'}).trim();
  const seed=join(home,'seed'),meta=join(home,'origin.git');
  mkdirSync(seed);
  git(seed,meta,'init','--template=');
  const put=(dir,name,text)=>{
    mkdirSync(join(dir,name,'..'),{recursive:true});
    writeFileSync(join(dir,name),text);
  };
  put(seed,relative,'original');
  put(seed,'.gitignore','ignored.js\n');
  git(seed,meta,'add','.');
  git(seed,meta,'commit','-m','Initial');
  const before=git(seed,meta,'rev-parse','HEAD');
  const base=join(home,'work','.steer-tasks',task);
  mkdirSync(base,{recursive:true});
  async function round(attempt=1,modify=()=>{}){
    const folder=mkdtempSync(join(base,'round-')),cwd=join(folder,'workspace');
    const dir=join(cwd,prefix), local=mkdtempSync(join(folder,'git-'));
    mkdirSync(dir,{recursive:true});
    git(dir,local,'init','--template=');
    git(dir,local,'fetch','--quiet','--no-tags',meta,before);
    git(dir,local,'update-ref','HEAD',before);
    git(dir,local,'read-tree',before);
    git(dir,local,'checkout-index','--all');
    const input={task,config:{key:prototype?3:8,type:prototype?'rd.design':'rd.develop'},
      githubDelivery:true,authorizedAction:false,step:5,attempt,target:'agent / node',
      repositories:[repo],branchPolicy:{skill:'@role/steer-branch-management',version:'1',cleanupVersion:1},
      title:'笔记',goal:'对齐现有风格',agreedScenario:{scenario:'打开列表'},
      workDraft:{projectId,requirementId:'5',...(attempt>1?{resumeFrom:'11'}:{})}};
    const scope={home,task,cwd,event:String(10+attempt),input,githubLogin:login,draftWorker:{...worker},
      repos:[{...repo,meta:local,dir,prefix,ref,before,remote:before,method:'gh'}]};
    modify(scope,input);
    await captureInputs(scope);
    return {...scope};
  }
  return {home,round,put,relative,prefix,git};
}

test('只恢复受阻时的变更源码，不缓存凭据、忽略项、链接、大文件或二进制，也不改 Git 索引',async t=>{
  const {home,round,relative,put,git}=fixture(t);
  const first=await round(),root=first.repos[0].dir;
  assert.equal(statSync(join(home,'steer-node/work-drafts')).mode&0o777,0o700);
  put(root,relative,'draft source');
  put(root,'src/new/文件.java','新内容');
  put(root,'src/api.js','const apiKey = "not-a-real-secret";');
  put(root,'src/样例.java','// 密钥：演示');
  put(root,'src/private.js','example');
  put(root,'cache/Test.java','cache');
  put(root,'node_modules/pkg/api.js','cache');
  put(root,'ignored.js','ignored');
  put(root,'huge.js',Buffer.alloc(1024*1024+1,'a'));
  put(root,'binary.js',Buffer.from([0,1,2]));
  put(root,'bad.js',Buffer.from([255]));
  put(root,'configuration.yml','password: hidden');
  const outside=join(home,'outside');
  writeFileSync(outside,'alone');
  symlinkSync(outside,join(root,'linked.js'));
  linkSync(outside,join(root,'hard.java'));
  const saved=await saveWorkDraft(home,first);
  assert.equal(saved.saved,true);
  assert.equal(saved.count,2);
  const archive=join(home,'steer-node/work-drafts/11.draft');
  assert.equal(statSync(archive).mode&0o777,0o600);
  assert.equal(readFileSync(archive).includes(Buffer.from('draft source').toString('base64')),false);
  assert.equal((await saveWorkDraft(home,first)).saved,false);
  const second=await round(2),repo=second.repos[0];
  const restored=await restoreWorkDraft(home,second);
  assert.equal(restored.restored,true);
  assert.equal(restored.count,2);
  assert.equal(readFileSync(join(repo.dir,relative),'utf8'),'draft source');
  assert.equal(readFileSync(join(repo.dir,'src/new/文件.java'),'utf8'),'新内容');
  assert.equal(readFileSync(outside,'utf8'),'alone');
  assert.equal(existsSync(join(repo.dir,'src/api.js')),false);
  assert.equal(git(repo.dir,repo.meta,'rev-parse','HEAD'),repo.before);
  assert.equal(git(repo.dir,repo.meta,'diff','--cached','--name-only'),'');
  assert.equal((await restoreWorkDraft(home,second)).restored,false);
  const third=await round(3,(_,i)=>i.workDraft.resumeFrom='12');
  assert.equal((await saveWorkDraft(home,second)).saved,true);
  assert.equal((await restoreWorkDraft(home,third)).restored,true);
});

test('只接紧邻原轮并绑定原项目、任务、需求、步骤、分支、账号和正式接入代次',async t=>{
  const {home,round,relative,put}=fixture(t);
  const first=await round();
  put(first.repos[0].dir,relative,'test');
  assert.equal((await saveWorkDraft(home,first)).saved,true);
  assert.equal((await restoreWorkDraft(home,await round(3))).restored,false);
  const valid=await round(2);
  for(const change of [
    (_,i)=>delete i.workDraft.resumeFrom,(_,i)=>i.workDraft.resumeFrom='../11',
    (_,i)=>i.workDraft.resumeFrom='8',(_,i)=>i.workDraft.projectId=randomUUID(),
    (_,i)=>i.workDraft.requirementId='6',(_,i)=>i.agreedScenario.scenario='打开详情',(_,i)=>i.userDecisions=['取消列表'],
    (_,i)=>i.task=randomUUID(),(_,i)=>i.step++,(_,i)=>i.config.key=9,
    (_,i)=>i.target='other / node',(_,i)=>i.kickoff=true,(_,i)=>i.authorizedAction=true,
    (_,i)=>i.deliveryOnly='11',(_,i)=>i.migration={},(_,i)=>i.githubDelivery=false,
    s=>s.githubLogin='other',s=>s.repos[0].before='c'.repeat(40),
    s=>s.repos[0].ref='refs/heads/other',s=>s.repos[0].branch='other',
    s=>s.draftWorker.engineId='333',s=>s.draftWorker.clientId='qa-steer-worker-'+'c'.repeat(32),
    s=>delete s.draftWorker.clientId,(_,i)=>i.handoff={resumeFrom:'7'},(_,i)=>i.feedback='重新按新需求做',
    s=>delete s.draftWorker
  ]){
    const second=structuredClone(valid);
    change(second,second.input);
    await captureInputs(second);
    assert.equal((await restoreWorkDraft(home,second)).restored,false,change.toString());
    assert.equal(readFileSync(join(second.repos[0].dir,relative),'utf8'),'original');
  }
  assert.equal((await restoreWorkDraft(home,valid)).restored,true);
  assert.equal(readFileSync(join(valid.repos[0].dir,relative),'utf8'),'test');
});

test('从主线开始的交互分析按原 SHA 接续，任务分支出现或基线变化即拒绝',async t=>{
  const {home,round,relative,put,git}=fixture(t,true);
  const baseOnly=(s,i)=>{
    i.config={key:58,type:'rd.role.design',stepType:'rd.design'};
    s.repos[0].remote='';
    // 旁边的链接会使整轮快照失效，但可以逐个比对正常文件与固定的 Git 对象。
    symlinkSync(home,join(s.cwd,'unrelated'));
  };
  const first=await round(1,baseOnly);
  assert.equal(first.originalFiles,null);
  put(first.repos[0].dir,relative,'<html>设计草稿</html>');
  assert.equal((await saveWorkDraft(home,first)).saved,true);
  const branch=await round(2,(s,i)=>{
    baseOnly(s,i);
    s.repos[0].remote=s.repos[0].before;
  });
  assert.equal((await restoreWorkDraft(home,branch)).restored,false);
  const moved=await round(2,(s,i)=>{
    baseOnly(s,i);
    const r=s.repos[0];
    git(r.dir,r.meta,'commit','--allow-empty','-m','new baseline');
    r.before=git(r.dir,r.meta,'rev-parse','HEAD');
  });
  assert.equal((await restoreWorkDraft(home,moved)).restored,false);
  const next=await round(2,baseOnly);
  assert.equal((await restoreWorkDraft(home,next)).restored,true);
  assert.equal(readFileSync(join(next.repos[0].dir,relative),'utf8'),'<html>设计草稿</html>');
});

test('原型草稿恢复前先核对全部现场，拒绝覆盖他人修改、外链路径和损坏的草稿',async t=>{
  const {home,round,put,relative}=fixture(t,true);
  const first=await round();
  put(first.repos[0].dir,relative,'<html>草稿</html>');
  put(first.repos[0].dir,'demo/new.html','<html>页面</html>');
  put(first.repos[0].dir,'demo/block.java','bad');
  assert.equal((await saveWorkDraft(home,first)).count,2);
  const second=await round(2);
  put(second.repos[0].dir,relative,'他人改动');
  assert.equal((await restoreWorkDraft(home,second)).restored,false);
  assert.equal(readFileSync(join(second.repos[0].dir,relative),'utf8'),'他人改动');
  assert.equal(existsSync(join(second.repos[0].dir,'demo/new.html')),false);
  const linked=await round(2);
  symlinkSync(home,join(linked.repos[0].dir,'demo'));
  assert.equal((await restoreWorkDraft(home,linked)).restored,false);
  assert.equal(existsSync(join(home,'new.html')),false);
  const clean=await round(2);
  assert.equal((await restoreWorkDraft(home,clean)).restored,true);
  assert.equal(readFileSync(join(clean.repos[0].dir,relative),'utf8'),'<html>草稿</html>');
  const archive=join(home,'steer-node/work-drafts/11.draft');
  const data=readFileSync(archive);
  data[15]^=1;
  writeFileSync(archive,data);
  assert.equal((await restoreWorkDraft(home,await round(2))).restored,false);
});

test('未开通草稿和只读派单保持原有快照规则，不初始化本地草稿',async t=>{
  const {home,round}=fixture(t);
  for(const modify of [(_,i)=>delete i.workDraft,(_,i)=>i.kickoff=true,(_,i)=>i.config.key=32]){
    const scope=await round(1,modify);
    assert.ok(scope.originalFiles instanceof Map);
    assert.equal((await saveWorkDraft(home,scope)).saved,false);
  }
  assert.equal(existsSync(join(home,'steer-node/work-drafts')),false);
});

function automatic(t){
  const {round,put,prefix,relative,home}=fixture(t,true);
  const name=prefix+'/'+relative;
  const html='<button>内容</button>';
  const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
  const open=(n=1,mutate=()=>{})=>round(n,(scope,i)=>{
    i.mode='auto';i.autoRepair=1;i.ledger=[];i.handoff={version:'1'};
    if(n>1)i.branchPolicy.skill='@role/steer-check-repair';
    if(n>1)i.repair={kind:'browser',phase:'AUTO_REPAIR',attempt:1,code:'TEST_MISSING',summary:'请补查',history:'',
      deadline:Date.now()+300000};
    scope.doc=join(home,'record');
    if(!existsSync(scope.doc))mkdirSync(scope.doc);
    scope.name='steer-result-5-'+n+'.json';
    scope.readSet={index:[],files:[]};
    scope.job={rule:{prompt:''},attempt:1,agent:{use:'codex',id:'agent',access:'edit'},development:i};
    scope.verification={evidence:new Map(),failures:new Map(),plan:{kind:'browser'},last:()=>null};
    mutate(i,scope.job);
    configureRepair(scope,scope.job);
  });
  async function submit(scope,outcome='completed',payload={},summary='已经完成',quality){
    put(scope.cwd,name,html);
    put(scope.cwd,scope.name,JSON.stringify({task:scope.task,event:scope.event,outcome,quality,handoff:[],
      evidence:'本轮原型已经完成所有实测',checks:{passed:true,fingerprint:'伪造'},files:[{name,sha256:hash(html)}]}));
    const proof=await deliver(scope,summary,()=>assert.fail(),undefined,payload);
    const data=JSON.parse(proof.output);
    assert.equal(hash(proof.output),proof.hash);
    assert.equal(data.summary,proof.summary);
    assert.deepEqual(data.github,[[scope.repos[0].before,scope.repos[0].before]]);
    return data;
  }
  return {open,submit,name,html,home};
}

test('实测缺失由节点降为受阻，漏填或冒报 quality 均不妨碍加密保存和自动补测',async t=>{
  const id=randomUUID();
  const due={kind:'browser',title:'补充弹窗键盘操作',id,action:'按键并复核焦点'};
  for(const quality of [undefined,{version:1,items:[{id,kind:due.kind,title:due.title,status:'RESOLVED',evidence:'模型自称已通过'}]}]){
    const {open,submit}=automatic(t);
    const scope=await open(1,i=>i.quality={version:1,kind:'browser',targets:[],due:[due]});
    const data=await submit(scope,'completed',{},'自称全部通过',quality);
    assert.equal(data.outcome,'blocked');
    assert.equal(data.quality,undefined);
    assert.equal(data.checks.passed,false);
    assert.equal(data.checks.saved,true);
    assert.equal(data.checks.repairCode,'TEST_MISSING');
  }
});

test('已有检查通过但遗漏样例时，只对同类实测草稿自动补测，原生提问和本人决策不重派',async t=>{
  const openItem={kind:'browser',status:'OPEN',title:'补齐筛选样例',evidence:'目前只有一种示例',suggestion:'补第二种并复测'};
  for(const type of ['open','decision','ask','general']){
    const {open,submit,html,name}=automatic(t);
    const scope=await open(1,i=>i.quality={version:1,kind:'browser',targets:[],due:[]});
    scope.verification.evidence.set(name,{hash:createHash('sha256').update(html).digest('hex'),summary:'既有路径均通过'});
    const item=structuredClone(openItem);
    if(type==='decision')item.status='DECISION';
    if(type==='general')item.kind='general';
    const quality={version:1,items:[item]};
    const data=await submit(scope,type==='decision'?'needs_input':'blocked',type==='ask'?{ask:[{title:'等待确认'}]}:{},
      '仍有遗漏',quality);
    assert.deepEqual(data.quality,quality);
    assert.equal(data.checks.saved,true);
    if(type==='open'){
      assert.equal(data.checks.repairCode,'TEST_MISSING');
      assert.match(data.checks.summary,/原型场景/);
      assert.ok(!data.checks.summary.includes(item.suggestion));
    }else assert.equal(data.checks.repairCode,undefined);
  }
});

test('真实改动缺测时不推送，回执、交接和台账均记受阻，同一模型可严格接续并限时复测',async t=>{
  const {open,submit,name,html,home}=automatic(t);
  const first=await open();
  const data=await submit(first);
  assert.equal(data.outcome,'blocked');
  assert.equal(data.checks.saved,true);
  assert.equal(data.checks.passed,false);
  assert.equal(data.checks.repairCode,'TEST_MISSING');
  assert.match(data.checks.fingerprint,/^[a-f0-9]{64}$/);
  assert.match(data.summary,/尚未完成实测/);
  assert.equal(data.checks.missing,true);
  assert.match(readFileSync(join(first.doc,'progress.xml'),'utf8'),/state="blocked"/);
  assert.equal(JSON.parse(readFileSync(join(first.doc,'read-11.json'))).outcome,'blocked');
  const changed=await open(2,(_,job)=>job.agent.model='other');
  changed.restored=(await restoreWorkDraft(home,changed)).restored;
  await assert.rejects(prepareRepair(changed,changed.job),/草稿/);
  const second=await open(2);
  second.restored=(await restoreWorkDraft(home,second)).restored;
  await prepareRepair(second,second.job);
  assert.equal(second.input.branchPolicy.skill,'@role/steer-branch-management');
  assert.equal(readFileSync(join(second.cwd,name),'utf8'),html);
  assert.ok(second.job.agent.timeout>0&&second.job.agent.timeout<=5);
  assert.match(second.job.rule.prompt,/重跑/);
  const again=await submit(second);
  assert.equal(again.checks.restored,true);
  assert.equal(again.checks.fingerprint,data.checks.fingerprint);
});

test('授权、只读、旧任务、其他执行器、过期或重复的原生领取一律禁止自动重派',async t=>{
  const {open}=automatic(t);
  for(const change of [
    i=>delete i.autoRepair,i=>i.mode='manual',i=>i.authorizedAction=true,i=>i.alignment={},i=>i.review={},
    i=>i.migration={},i=>i.kickoff=true,i=>i.config.key=52,(_,j)=>j.agent.use='command',(_,j)=>j.agent.access='read',
    i=>i.branchPolicy.skill='@role/steer-branch-management',
    (_,j)=>j.attempt=2,i=>i.repair.deadline=Date.now()-1,i=>i.repair.attempt=9,i=>i.repair.kind='java'
  ]){
    await assert.rejects(open(2,change),error=>{
      const result=preparationFailure({repair:{}},error);
      assert.equal(result.outcome,'cancelled');
      return result.summary.startsWith('交付待核对，');
    });
  }
});

test('需要本人、要求原生提问、跨范围文件、没有保存成功的草稿均不派工',async t=>{
  for(const type of ['needs_input','ask','pending','partial','failed']){
    const {open,submit}=automatic(t);
    const scope=await open();
    if(type==='partial')writeFileSync(join(scope.repos[0].dir,'private.txt'),'hidden');
    if(type==='failed')scope.savedWork=Promise.resolve({saved:false});
    const result=await submit(scope,type==='needs_input'?type:'blocked',type==='ask'?{ask:[{title:'确认'}]}:{},
      type==='pending'?'待你处理：范围':'缺少条件');
    assert.equal(result.checks.passed,false);
    assert.equal(result.checks.repairCode,undefined);
    assert.equal(result.checks.fingerprint,undefined);
  }
});

test('原型整改仅接续同一份评审意见，不能改为评审或换问题',async t=>{
  const {open,submit,home}=automatic(t);
  const revise=i=>{
    i.config.key=53;
    i.review={mode:'revise',items:['补齐详情交互'],parent:'3'};
  };
  const source=await open(1,revise);
  assert.equal((await submit(source)).checks.repairCode,'TEST_MISSING');
  const altered=await open(2,i=>{revise(i);i.review.items[0]='修改背景';});
  assert.equal((await restoreWorkDraft(home,altered)).restored,false);
  const restored=await open(2,revise);
  assert.equal((await restoreWorkDraft(home,restored)).restored,true);
  await assert.rejects(open(2,i=>{revise(i);i.review.mode='verify';}),/来源不匹配/);
});

test('失败操作随草稿加密，漏跑、跨文件复测和删断言均不能交付，修正参数须留下依据',async t=>{
  const {open,submit,name,html,home}=automatic(t);
  const path=['--steps','Tab','focus:打开','Enter','text:这里是原始操作'];
  const drivers={probeBrowser:async()=>({ok:true}),checkBrowser:async(_,options)=>{
    if(options.path.includes(path.at(-1)))return {ok:false,repairable:true,summary:'没有看到预期内容'};
    const view={interactive:true,keys:2,tabs:1,focus:1,assertions:2};
    return {ok:true,summary:'核验通过',viewports:[view,view]};
  }};
  const scoped=async n=>{
    const scope=await open(n);
    scope.verification=await prepareChecks(scope,scope.job,{drivers});
    t.after(()=>scope.verification.close());
    scope.run=(...args)=>promisify(execFile)('/bin/sh',['.steer-verify.sh',...args],{cwd:scope.cwd,timeout:8000});
    return scope;
  };
  const first=await scoped(1);
  writeFileSync(join(first.cwd,name),html);
  await assert.rejects(first.run(name,...path),e=>e.stdout.includes('没有看到预期内容'));
  first.verification.close();
  const blocked=await submit(first);
  assert.equal(blocked.checks.repairCode,'TEST_FAILED');
  assert.ok(!JSON.stringify(blocked).includes(path.at(-1)));
  assert.ok(!readFileSync(join(home,'steer-node/work-drafts/11.draft')).includes(path.at(-1)));
  const second=await scoped(2);
  second.restored=(await restoreWorkDraft(home,second)).restored;
  await prepareRepair(second,second.job);
  assert.ok(second.job.rule.prompt.includes('--replay'));
  assert.ok(!second.job.rule.prompt.includes(path.at(-1)));
  const initial={files:[{name,sha256:createHash('sha256').update(html).digest('hex')}]};
  const verify=()=>validateChecks(second,initial,false);
  await assert.rejects(second.run('docs/team/notes/其他.html','--replay','101'));
  await second.run(name,...path.slice(0,-1),'text:首页');
  assert.throws(verify,/尚未完成实测/);
  await assert.rejects(second.run(name,'--replay','101'),e=>e.stdout.includes('--correct 101'));
  await assert.rejects(second.run(name,'--correct','101',...path.slice(0,-1)),e=>e.stdout.includes('不能删除'));
  assert.throws(verify,/实测未通过/);
  await second.run(name,'--correct','101',...path.slice(0,-1),'text:修正操作');
  verify();
  assert.match(initial.checks.summary,/复测原失败路径 1 条，修正参数 1 条/);
  const updated=html+'<p>新稿</p>';
  writeFileSync(join(second.cwd,name),updated);
  initial.files[0].sha256=createHash('sha256').update(updated).digest('hex');
  await second.run(name,...path.slice(0,-1),'text:首页');
  assert.throws(verify,/尚未完成实测/);
  await second.run(name,'--replay','101');
  verify();
  assert.equal(initial.checks.passed,true);
});

test('中断的预检不占用本事件草稿，下一次领取仍能写入并接续',async t=>{
  const {home,round,put,relative}=fixture(t,true);
  const first=await round();
  put(first.repos[0].dir,relative,'<html>原草稿</html>');
  const controller=new AbortController();
  const cancelled=saveWorkDraft(home,first,controller.signal);
  controller.abort();
  assert.equal((await cancelled).saved,false);
  put(first.repos[0].dir,relative,'<html>最新草稿</html>');
  assert.ok((await saveWorkDraft(home,first)).saved);
  const next=await round(2);
  assert.ok((await restoreWorkDraft(home,next)).restored);
  assert.equal(readFileSync(join(next.repos[0].dir,relative),'utf8'),'<html>最新草稿</html>');
});

test('服务端确认的追加补充可找回原草稿，仍以新意见绑定下一轮，不跨越多轮和输入变更',async t=>{
  const {home,round,put,relative}=fixture(t);
  const first=await round(1,(_,i)=>{i.codeDelivery=1;i.userDecisions=['甲'];});
  put(first.repos[0].dir,relative,'延续原实现');
  assert.equal((await saveWorkDraft(home,first)).saved,true);
  const append=(_,i)=>{
    i.codeDelivery=1;
    i.userDecisions=['甲','乙'];
    i.workDraft.supplement={event:'11',attempt:1,priorCount:1};
    if(i.attempt>2)i.workDraft.resumeFrom=String(9+i.attempt);
  };
  for(const edit of [
    i=>{i.userDecisions[0]='其他意见';},i=>{i.feedback='改变原要求';},i=>{i.workDraft.requirementId='6';},
    i=>{i.workDraft.supplement.event='10';},i=>{i.documentationDelivery=1;},i=>{i.returnToReview=7;},
    i=>{i.workDraft.supplement.priorCount=0;},i=>{i.userDecisions.push('丙');}
  ]){
    const bad=await round(2,(s,i)=>{append(s,i);edit(i);});
    assert.equal((await restoreWorkDraft(home,bad)).restored,false);
  }
  const tooOld=await round(4,append);
  assert.equal((await restoreWorkDraft(home,tooOld)).restored,false);
  const adjacent=await round(2,append);
  assert.equal((await restoreWorkDraft(home,adjacent)).restored,true);
  const next=await round(3,append);
  assert.equal((await restoreWorkDraft(home,next)).restored,true);
  assert.equal(readFileSync(join(next.repos[0].dir,relative),'utf8'),'延续原实现');
  assert.equal((await saveWorkDraft(home,next)).saved,true);
  const later=await round(4,(_,i)=>{i.codeDelivery=1;i.userDecisions=['甲','乙'];i.workDraft.resumeFrom='13';});
  assert.equal((await restoreWorkDraft(home,later)).restored,true);
});

test('首条本人补充可以恢复没有历史意见的开发草稿',async t=>{
  const {home,round,put,relative}=fixture(t);
  const first=await round();
  put(first.repos[0].dir,relative,'继续');
  assert.equal((await saveWorkDraft(home,first)).saved,true);
  const next=await round(2,(_,i)=>{
    i.codeDelivery=1;
    i.userDecisions=['继续完成'];
    i.workDraft.supplement={event:'11',attempt:1,priorCount:0};
  });
  assert.equal((await restoreWorkDraft(home,next)).restored,true);
});

test('Java 判空、动态标识和键前缀可以恢复，敏感字面量仍不保存，遗漏明确报告',async t=>{
  const {home,round,put}=fixture(t);
  const first=await round(),root=first.repos[0].dir;
  const safe=['state, secret == null ? null : vault.lookup(secret)',
    'var token = UUID.randomUUID().toString().replace("-", "");','String digest = vault.lookup("notice-token:" + token);'];
  const blocked=['String secret = "dummy";','var token = "literal";',
    'String secret = "example"; if (secret == null) return;',
    'var token = UUID.randomUUID().toString(); String password = "stop";'];
  for(const [i,body] of [...safe,...blocked].entries())put(root,'src/Class'+i+'.java',body);
  const saved=await saveWorkDraft(home,first);
  assert.equal(saved.count,safe.length);
  assert.equal(saved.omitted,blocked.length);
  const second=await round(2);
  const result=await restoreWorkDraft(home,second);
  assert.match(result.summary,/另有 4 个变动/);
  for(const [i,body] of safe.entries())
    assert.equal(readFileSync(join(second.repos[0].dir,'src/Class'+i+'.java'),'utf8'),body);
  for(const i of blocked.keys())assert.equal(existsSync(join(second.repos[0].dir,'src/Class'+(safe.length+i)+'.java')),false);
});

test('仅客户端岗位接续项目描述，仍排除普通环境配置和包含敏感值的项目文件',async t=>{
  const {home,round,put}=fixture(t);
  const client=(_,i)=>{i.config.key=9;};
  const first=await round(1,client);
  put(first.repos[0].dir,'iPhone/project.yml','name: Example');
  put(first.repos[0].dir,'iPhone/config.yml','name: Other');
  put(first.repos[0].dir,'tools/project.yml','password: blocked');
  assert.equal((await saveWorkDraft(home,first)).count,1);
  const second=await round(2,client);
  assert.equal((await restoreWorkDraft(home,second)).count,1);
  assert.equal(readFileSync(join(second.repos[0].dir,'iPhone/project.yml'),'utf8'),'name: Example');
  const other=await round(3);
  put(other.repos[0].dir,'iPhone/project.yml','name: Example');
  assert.equal((await saveWorkDraft(home,other)).saved,false);
});
