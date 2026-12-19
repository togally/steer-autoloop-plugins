import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,realpathSync,readFileSync,writeFileSync,rmSync,existsSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {isolate,prepareGithub,deliver,prove,restoreDelivery,SkillUnavailable} from '../steer-engine-management/development-work.mjs';
import {digest,bundleStore,upload,download} from '../steer-engine-management/development-bundle.mjs';
import {installPreflight} from '../steer-engine-management/development-preflight.mjs';
import {preparationFailure} from '../steer-engine-management/worker-mqtt-bridge.mjs';
import {KICKOFF_POLICY} from '../steer-engine-management/development-github.mjs';
import {freezeInput,attachInput,readProgress} from '../steer-engine-management/development-run.mjs';
import {developmentSource} from '../steer-engine-management/builtin-source.mjs';
import {decoded} from '../steer-engine-management/worker-mqtt-transport.mjs';

const record='steer-kickoff.txt';
const evidence={scenario:'打开项目后逐条查看原记录。',reference:'项目列表使用表格，点击记录显示详情。',question:'建议沿用详情弹窗，可以吗？'};
const alignment={parent:randomUUID(),summary:'原任务已有列表数据，样例需要重做。',
  options:[{index:0,name:'核对需求'},{index:3,name:'重新确认交互'}]};
const aligned={...evidence,reuse:'保留列表数据，重做详情入口',restart:3,reason:'原设计没有体现逐条查看的需要'};
function root(t){
  const path=realpathSync(mkdtempSync(join(tmpdir(),'steer-kickoff-')));
  t.after(()=>rmSync(path,{recursive:true,force:true}));
  return path;
}
function task(extra={}){
  return {context:{events:[{id:'steer-23'}]},rule:{},development:{
    task:randomUUID(),step:0,attempt:1,config:{key:57,type:'rd.plan'},branch:'main',kickoff:true,
    handoff:{version:'1',instructions:'核对原始信息'},previous:[],ledger:[],...extra}};
}
function submit(scope,changes={},name=record,body='已有列表可作参考'){
  writeFileSync(join(scope.cwd,name),body);
  const result={event:scope.event,task:scope.task,files:[{name,sha256:digest(body)}],handoff:[],
    evidence:JSON.stringify(evidence),...(scope.input.kickoff?{outcome:'completed',summary:'已核对列表交互'}:{}),...changes};
  writeFileSync(join(scope.cwd,scope.name),JSON.stringify(result));
}
const check=scope=>spawnSync(process.execPath,['.steer-check.mjs'],{cwd:scope.cwd,encoding:'utf8'});
const finish=(scope,summary='请看看这份简短样例')=>deliver(scope,summary,async()=>assert.fail('小文件无需分块'));
const git=(cwd,...args)=>execFileSync('git',['-C',cwd,'-c','user.name=Test','-c','user.email=test@example.org',...args],
  {encoding:'utf8',stdio:'pipe'}).trim();
function seed(path){
  git(path,'init','-b','main');
  writeFileSync(join(path,'列表.jsx'),'table');
  writeFileSync(join(path,'.gitignore'),'ignored.txt\n');
  git(path,'add','.');
  git(path,'commit','-m','seed');
  return git(path,'rev-parse','HEAD');
}

test('研发步骤保留实际状态，仅在缺失时识别首行约定。预检不能替代交付复验',async t=>{
  const path=root(t);
  const job=task({kickoff:false,config:{key:8,type:'rd.develop'}});
  const scope=await prepareGithub(isolate(path,job),job);
  assert.match(job.rule.prompt,/blocked.*needs_input/);
  for(const outcome of ['blocked','needs_input','completed',undefined]){
    submit(scope,{outcome});
    const proof=prove(scope,'已记录本次核验材料');
    assert.equal(proof.hash,digest(proof.output));
    assert.equal(JSON.parse(proof.output).outcome,outcome);
    const xml=readFileSync(join(scope.doc,'progress.xml'),'utf8');
    const blocked=outcome==='blocked'||outcome==='needs_input';
    assert.equal(xml.includes('state="blocked"'),blocked);
    assert.equal(xml.includes('action="block"'),blocked);
    assert.equal(xml.includes('action="submit"'),!blocked);
  }
  submit(scope);
  assert.equal(JSON.parse(prove(scope,'待你处理：没有必需的规范').output).outcome,'needs_input');
  assert.equal(JSON.parse(prove(scope,'完成核验\n待你处理：旧版提示已移除').output).outcome,undefined);
  submit(scope,{summary:'待你处理: 确认范围'});
  assert.equal(JSON.parse(prove(scope,'核对完毕').output).outcome,'needs_input');
  submit(scope,{outcome:'completed'});
  assert.throws(()=>prove(scope,'待你处理：缺少手册'),/冲突/);
  for(const outcome of ['unknown','',' completed',null,[],{},42]){
    submit(scope,{outcome});
    assert.throws(()=>prove(scope,'已提交'),/outcome/);
  }
});

test('修改与复审可以只交阻塞原因，摘要、交接原件和成果文件仍须独立核验',async t=>{
  const path=root(t),name='核对.txt',summary='还缺可核对的原始资料',evidence='在项目目录未找到需核对的界面设计稿';
  const handoff=[{event:'22',note:'已核对上一版需求正文与原始意见'}];
  const previous=[{step:0,event:'22',output:JSON.stringify({summary:'上一版需求',
    files:[{name:'需求.md',content:'原文',sha256:digest('原文')}]})}];
  for(const [key,mode] of [[51,'revise'],[50,'verify']]){
    const job=task({kickoff:false,step:1,config:{key},review:{mode,items:['核对原稿']},previous});
    const scope=await prepareGithub(isolate(path,job),job);
    installPreflight(scope);
    assert.match(job.rule.prompt,/可省略 resolution/);
    for(const outcome of ['blocked','needs_input']){
      submit(scope,{outcome,summary,handoff,evidence,resolution:{open:[]}},name);
      assert.equal(check(scope).status,0);
      const proof=prove(scope,summary),output=JSON.parse(proof.output);
      assert.equal(proof.hash,digest(proof.output));
      assert.equal(output.outcome,outcome);
      assert.equal(output.summary,summary);
      assert.equal(output.evidence,evidence);
      assert.equal(output.handoff.resolution,undefined);
      const note=JSON.parse(readFileSync(join(scope.doc,'read-'+scope.event+'.json'),'utf8'));
      assert.equal(note.outcome,outcome);
      assert.equal(note.resolution,undefined);
      assert.deepEqual(note.notes,handoff);
      assert.match(readFileSync(join(scope.doc,'progress.xml'),'utf8'),/action="block"/);
    }
    for(const outcome of ['completed',undefined]){
      submit(scope,{outcome,summary,handoff,evidence},name);
      assert.match(check(scope).stderr,/实际诉求/);
      assert.throws(()=>prove(scope,summary),/实际诉求/);
    }
    submit(scope,{summary:'待你处理：旧式说明',handoff,evidence},name);
    assert.match(check(scope).stderr,/实际诉求/);
    assert.throws(()=>prove(scope,summary),/实际诉求/);
    const blocked={outcome:'blocked',summary,handoff,evidence};
    submit(scope,{...blocked,summary:' '},name);
    assert.match(check(scope).stderr,/summary/);
    assert.throws(()=>prove(scope,summary),/summary/);
    submit(scope,{...blocked,handoff:[]},name);
    assert.match(check(scope).stderr,/交接/);
    assert.throws(()=>prove(scope,summary),/交接/);
    submit(scope,blocked,name);
    assert.throws(()=>prove(scope,' '),/summary/);
    writeFileSync(join(scope.cwd,name),'核验记录已被改写');
    assert.match(check(scope).stderr,/摘要不符/);
    assert.equal(prove(scope,summary),undefined);
    submit(scope,blocked,name);
    const original=scope.readSet.files[0].local;
    chmodSync(original,0o600);
    writeFileSync(original,'篡改原文');
    assert.throws(()=>prove(scope,summary),/交接副本/);
  }
});

test('授权及迁移任务不能靠自报受阻绕过复核',async t=>{
  const path=root(t);
  for(const policy of [{authorizedAction:true},{migration:{}}]){
    const job=task({kickoff:false,config:{key:50},review:{mode:'verify',items:['核对原稿']}});
    const scope=await prepareGithub(isolate(path,job),job);
    Object.assign(scope.input,policy);
    installPreflight(scope);
    submit(scope,{outcome:'blocked',summary:'缺少原始稿',evidence:'在核验目录找不到原始稿'},'核对.txt');
    assert.match(check(scope).stderr,/实际诉求/);
    assert.throws(()=>prove(scope,'缺少原始稿'),/实际诉求/);
  }
});

test('缺失已选择的必要手册立即停止当前交接，不自动读取其他目录',t=>{
  const path=root(t);
  const job=task({kickoff:false,config:{key:8,skill:'java-development-standards'}});
  assert.throws(()=>isolate(path,job),error=>{
    assert.ok(error instanceof SkillUnavailable);
    const failure=preparationFailure(job.development,error);
    assert.equal(failure.outcome,'cancelled');
    assert.match(failure.summary,/交付待核对，.*java-development-standards/);
    assert.equal(preparationFailure({},error).outcome,'failed');
    return true;
  });
});

test('沟通与步骤、策略绑定，不能夹带迁移或授权操作',t=>{
  const path=root(t);
  for(const extra of [{step:1},{config:{key:8}},{config:{key:57,type:'rd.develop'}},{authorizedAction:true},{analysis:true},{migration:{}},
      {codeDelivery:1},{codeReview:1},
      {githubDelivery:true},{githubDelivery:true,branchPolicy:{skill:'@role/steer-branch-management'}},
      {kickoff:false,config:{key:8},branchPolicy:{skill:KICKOFF_POLICY}},
      {kickoff:false,githubDelivery:true,branchPolicy:{skill:KICKOFF_POLICY,version:'1'}}]){
    assert.throws(()=>isolate(path,task(extra)),/开工沟通/);
  }
});

test('需求分析沿用旧编号，未开启或主动跳过沟通时照常交付需求正文',async t=>{
  const path=root(t);
  for(const job of [task(),task({kickoff:false}),task({kickoff:false,step:2})]){
    if(job.development.kickoff)delete job.development.kickoff;
    const scope=await prepareGithub(isolate(path,job),job);
    assert.doesNotMatch(job.rule.prompt,/只读沟通|steer-kickoff\.txt/);
    submit(scope,{evidence:'已核对原有列表和评审要求'},'需求分析.md','整理后的需求正文');
    const output=JSON.parse(prove(scope,'需求分析完成').output);
    assert.equal(output.files[0].name,'需求分析.md');
    assert.equal(output.files[0].content,'整理后的需求正文');
  }
});

test('开工沟通须显式填写清单状态和摘要，最终交付另核对原生摘要',async t=>{
  const path=root(t),job=task();
  const scope=await prepareGithub(isolate(path,job),job);
  for(const changes of [{outcome:undefined},{outcome:undefined,summary:'待你处理：请确认方向'}]){
    submit(scope,changes);
    assert.match(check(scope).stderr,/outcome/);
    await assert.rejects(finish(scope),/outcome/);
  }
  for(const value of [undefined,'','   ',null,[],{}]){
    submit(scope,{summary:value});
    assert.match(check(scope).stderr,/summary/);
    await assert.rejects(finish(scope),/summary/);
    submit(scope);
    await assert.rejects(deliver(scope,value,async()=>assert.fail()),/最终回执.*summary/);
  }
  assert.equal(check(scope).status,0);
  const output=JSON.parse((await finish(scope,'已提供使用场景')).output);
  assert.equal(output.summary,'已提供使用场景');
  assert.equal(output.outcome,'completed');
  assert.deepEqual(output.files.map(item=>item.name),[record]);
});

test('沟通稿分块传输仍保留原生摘要、状态、交接摘要和唯一文件，下一轮能重读原文',async t=>{
  const path=root(t),job=task();
  const scope=await prepareGithub(isolate(path,job),job);
  const body='用于模式切换的长样本。'.repeat(800);
  submit(scope,{},record,body);
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const store=bundleStore(db),signal=new AbortController().signal;
  const rpc=identity=>({request:async packet=>({status:200,payload:store.transfer(identity,packet.payload)})});
  store.bind('current',job);
  const summary='已提供列表弹窗样例';
  const proof=await deliver(scope,summary,transfer=>upload(rpc('current'),{run:1,token:'test'},signal,transfer));
  assert.ok(store.verify('current',proof));
  assert.equal(proof.hash,digest(proof.output));
  const output=JSON.parse(proof.output);
  assert.equal(output.bundle.count,1);
  assert.equal(output.handoff.steps,0);
  assert.equal(output.outcome,'completed');
  assert.equal(output.summary,summary);
  assert.equal(proof.summary,summary);
  assert.deepEqual(output.files,[{name:record,sha256:digest(body)}]);
  const next=task({task:scope.task,step:1,kickoff:false,previous:[{step:0,event:scope.event,output:proof.output}]});
  next.context.events[0].id='steer-24';
  next.run=2;
  next.token='test';
  store.bind('next',next);
  await download(rpc('next'),next,signal);
  const consumer=await prepareGithub(isolate(path,next),next);
  assert.equal(consumer.readSet.index[0].summary,summary);
  assert.equal(readFileSync(consumer.readSet.files[0].local,'utf8'),body);
});

test('开工与重新对齐共用一份讨论手册，总体建议和本轮要求的清单分开交付',async t=>{
  for(const previous of [undefined,alignment]){
    for(const discussion of ['1.0.1',undefined,' ']){
      const path=root(t);
      const job=task({alignment:previous,rolePrompt:'讨论手册正文',guidance:{discussion,chat:'续聊专用正文'}});
      await prepareGithub(isolate(path,job),job);
      const {prompt}=job.rule;
      assert.equal(prompt.split('讨论手册正文').length,2);
      assert.doesNotMatch(prompt,/续聊专用正文/);
      assert.equal(job.development.guidance.chat,'续聊专用正文');
      assert.equal(prompt.includes('先核对项目中相似页面'),!discussion?.trim());
      assert.match(prompt,/question（总体建议或直接答复，180 字内）。若本轮派单要求 recommendations，另附完整清单/);
      assert.match(prompt,/不修改项目，不操作 Git/);
      if(previous)assert.match(prompt,/旧任务对齐.*reuse.*restart.*reason/);
    }
  }
});

test('沟通修订和普通下游均能只读接续已核验的讨论稿，不能篡改交接副本',async t=>{
  const path=root(t),first=task({config:{key:57,type:'rd.role.product',stepType:'rd.plan'}});
  const a=await prepareGithub(isolate(path,first),first);
  submit(a,{outcome:'completed'});
  const draft=await finish(a);
  const next=async(previous,kickoff,event)=>{
    const job=task({task:a.task,kickoff,attempt:kickoff?2:1,step:kickoff?0:1,
      previous:[{step:0,event:previous.event,output:previous.output}]});
    job.context.events[0].id='steer-'+event;
    return prepareGithub(isolate(path,job),job);
  };
  const b=await next(draft,true,'24');
  assert.deepEqual(JSON.parse(b.readSet.index[0].evidence),evidence);
  submit(b,{handoff:[{event:'23',note:'已核对上一轮的方向和需要调整的内容'}]},record,'修订后的例子');
  const revised=await finish(b);
  const c=await next(revised,false,'25');
  const file=c.readSet.files[0].local;
  assert.equal(readFileSync(file,'utf8'),'修订后的例子');
  submit(c,{handoff:[{event:'24',note:'按修订后的使用例子撰写需求正文'}],evidence:'已逐项对照用户决定和原始约定'},'需求.md');
  assert.equal(JSON.parse(prove(c,'新稿完成').output).files[0].name,'需求.md');
  chmodSync(file,0o600);
  writeFileSync(file,'篡改的例子');
  assert.throws(()=>prove(c,'新稿完成'),/交接副本/);
});

test('本地沟通仅展示基准快照，不泄露 Git 元数据，不允许修改项目和漏报外部文件',async t=>{
  const path=root(t),head=seed(path);
  writeFileSync(join(path,'列表.jsx'),'uncommitted');
  const job=task();
  const scope=await prepareGithub(isolate(path,job),job);
  assert.equal(scope.base,head);
  assert.equal(readFileSync(join(scope.cwd,'project/列表.jsx'),'utf8'),'table');
  assert.equal(existsSync(join(scope.cwd,'project/.git')),false);
  assert.match(job.rule.prompt,/先核对项目中相似页面/);
  submit(scope,{outcome:'completed'});
  assert.equal(check(scope).status,0);
  assert.throws(()=>prove(scope,'不能绕过工作区检查'),/只读工作区/);
  writeFileSync(join(scope.cwd,'steer-progress.md'),'工作区记录');
  const proof=await finish(scope);
  assert.equal(proof.hash,digest(proof.output));
  const output=JSON.parse(proof.output);
  assert.equal(output.outcome,'completed');
  assert.deepEqual(JSON.parse(output.evidence),evidence);
  assert.equal(output.github,undefined);
  assert.equal(output.files[0].name,record);
  assert.equal(readFileSync(join(path,'列表.jsx'),'utf8'),'uncommitted');
  writeFileSync(join(scope.cwd,'project/列表.jsx'),'changed');
  await assert.rejects(finish(scope),/只读/);
  writeFileSync(join(scope.cwd,'project/列表.jsx'),'table');
  writeFileSync(join(scope.cwd,'额外.txt'),'extra');
  await assert.rejects(finish(scope),/只读/);
});

test('无仓库也能讨论。只有完整的短样例可送审，阻塞与缺少判断条件可单独说明',async t=>{
  const path=root(t),job=task();
  const scope=await prepareGithub(isolate(path,job),job);
  for(const [key,limit] of [['scenario',260],['question',180],['reference',180]]){
    for(const value of [undefined,' ',123,'字'.repeat(limit+1)]){
      submit(scope,{evidence:JSON.stringify({...evidence,[key]:value})});
      await assert.rejects(finish(scope),new RegExp(key));
    }
    assert.match(check(scope).stderr,new RegExp(key));
    submit(scope,{evidence:JSON.stringify({...evidence,[key]:'字'.repeat(limit)})});
    await finish(scope);
  }
  submit(scope,{outcome:'other'});
  assert.match(check(scope).stderr,/outcome/);
  await assert.rejects(finish(scope),/outcome/);
  submit(scope,{evidence:'普通文字不能替代沟通样例'});
  await assert.rejects(finish(scope),/JSON/);
  for(const outcome of ['needs_input','blocked']){
    submit(scope,{outcome,evidence:'需要本人补齐产品范围'});
    assert.equal(check(scope).status,0);
    const result=JSON.parse((await finish(scope,'待你处理：范围不清')).output);
    assert.equal(result.outcome,outcome);
  }
  submit(scope,{},'report.md');
  assert.match(check(scope).stderr,/steer-kickoff/);
  await assert.rejects(finish(scope),/只读/);
});

test('旧任务对齐须用独立的只读沟通派单，起点选择来自有效的步骤表',t=>{
  const path=root(t);
  for(const extra of [{kickoff:false,alignment},{alignment,task:alignment.parent},
    {alignment:{...alignment,parent:' '}},{alignment:{...alignment,parent:42}},{alignment:{...alignment,options:[]}},
    {alignment:{...alignment,options:[alignment.options[0],alignment.options[0]]}},
    ...[null,{index:1,name:' '},{index:-1,name:'原型'},{index:'0',name:'原型'},{index:0.5,name:'原型'}]
      .map(row=>({alignment:{...alignment,options:[row]}}))]){
    assert.throws(()=>isolate(path,task(extra)),/旧任务对齐/);
  }
  assert.equal(existsSync(join(path,'.steer-tasks')),false);
});

test('旧任务对齐从引擎冻结、按身份接单到回执保留候选项和建议，普通沟通不增加字段',async t=>{
  const path=root(t);
  const {development}=task({alignment,target:'product / local',config:{key:57,type:'rd.role.product',stepType:'rd.plan'}});
  const subject='project/'+development.task+'/0',type=development.config.type;
  const event={id:'steer-23',subject,type,source:developmentSource,detail:'steer-rd/1'};
  const message={subject,type,development};
  freezeInput(path,'23',message);
  const changed={...development,alignment:{...alignment,options:[{index:1,name:'更换候选项'}]}};
  assert.throws(()=>freezeInput(path,'23',{...message,development:changed}),/已冻结/);
  const job={rule:{},context:{events:[event]},agent:{id:'product'}};
  assert.throws(()=>attachInput(path,'another',job),/目标/);
  attachInput(path,'local',job);
  const envelope={schemaVersion:1,requestId:randomUUID(),type:'WORKER_RPC_RESULT',status:200,payload:{job}};
  const received=decoded({retain:false},Buffer.from(JSON.stringify(envelope))).payload.job;
  assert.deepEqual(received.development.alignment,alignment);
  const scope=await prepareGithub(isolate(path,received),received);
  assert.match(received.rule.prompt,/旧任务对齐.*reuse.*restart.*reason/);
  assert.ok(received.rule.prompt.includes(alignment.summary));
  assert.ok(received.rule.prompt.includes(alignment.options[1].name));
  const checker=readFileSync(join(scope.cwd,'.steer-check.mjs'),'utf8');
  assert.ok(!checker.includes(alignment.parent)&&!checker.includes(alignment.summary));
  submit(scope,{evidence:JSON.stringify(aligned)});
  assert.equal(check(scope).status,0);
  const proof=await finish(scope,'建议从原型继续，保留已确认的列表字段');
  const db=new DatabaseSync(join(path,'hub.db'));
  t.after(()=>db.close());
  db.exec('create table projections(collection text,key text,data text);create table run_events(event_id integer,run_id integer);insert into run_events values(1,2)');
  const add=(c,k,v)=>db.prepare('insert into projections values(?,?,?)').run(c,String(k),JSON.stringify(v));
  add('events',1,{...event,id:1,key:event.id});
  add('runs',2,{id:2,state:'done',finished_at:'now',agent:'product',rule:'r',rules_version:4,last_result:'done',summary:proof.summary});
  add('config',4,{value:{rules:[{name:'r',to:'product'}],agents:{product:{worker:'local'}}}});
  writeFileSync(join(path,'steer-node/development/proof-2.json'),JSON.stringify({...proof,worker:'local'}));
  const progress=readProgress(path,'23',{...message,nativeEvent:'1'});
  assert.equal(progress.verifiedSha256,digest(progress.output));
  const output=JSON.parse(progress.output);
  assert.deepEqual(JSON.parse(output.evidence),aligned);
  assert.equal(output.outcome,'completed');
  assert.deepEqual(output.files.map(f=>f.name),[record]);
  assert.equal(existsSync(join(path,'.steer-tasks',alignment.parent)),false);
});

test('旧任务仅能建议可选起点，预检和最终核验均限制重用说明、原因和短记录',async t=>{
  const path=root(t),job=task({alignment});
  const scope=await prepareGithub(isolate(path,job),job);
  for(const [key,values] of [['reuse',[undefined,' ',false,'字'.repeat(181)]],
    ['reason',[undefined,' ',true,'字'.repeat(121)]],['restart',[undefined,'0',null,[],true,-1,0.5,1,4]]]){
    for(const value of values){
      submit(scope,{evidence:JSON.stringify({...aligned,[key]:value})});
      await assert.rejects(finish(scope),new RegExp(key));
    }
    assert.match(check(scope).stderr,new RegExp(key));
  }
  const zero=JSON.stringify({...aligned,reuse:'字'.repeat(180),reason:'字'.repeat(120),restart:0});
  for(const bytes of ['','  ','字'.repeat(1201),'x\0y',Buffer.from([255,254])]){
    submit(scope,{evidence:zero},record,bytes);
    assert.match(check(scope).stderr,/纯文本短记录/);
    await assert.rejects(finish(scope),/纯文本短记录/);
  }
  submit(scope,{evidence:zero},record,'字'.repeat(1200));
  assert.equal(check(scope).status,0);
  assert.equal(JSON.parse((await finish(scope)).output).evidence,zero);
  for(const outcome of ['blocked','needs_input']){
    submit(scope,{outcome,summary:'缺少原始材料',evidence:'当前输入里没有可核对的原始界面'},record,'字'.repeat(1200));
    assert.equal(check(scope).status,0);
    assert.equal(JSON.parse((await finish(scope,'缺少原始材料')).output).outcome,outcome);
  }
});

test('GitHub 讨论不创建远端分支。未完成的后续开发仅交回核验记录，保留实际起点',async t=>{
  const path=root(t),origin=process.env.PATH;
  const real=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  t.after(()=>{process.env.PATH=origin;});
  const source=mkdtempSync(join(path,'seed-')),head=seed(source);
  const repo=join(path,'team/api.git');
  mkdirSync(join(path,'team'));
  git(source,'clone','--bare',source,repo);
  // 仓库实际指向隔离的本地 Git，记录所有可能形成业务写入的命令。
  writeFileSync(join(path,'git'),'#!/bin/sh\nexport GIT_ALLOW_PROTOCOL=file\n'+
    'for a in "$@"; do case "$a" in push|commit-tree) echo "$a" >>"'+path+'/writes";; esac; done\n'+
    'exec "'+real+'" -c "url.file://'+path+'/.insteadOf=https://github.com/" "$@"\n',{mode:0o700});
  writeFileSync(join(path,'gh'),'#!/bin/sh\necho test\n',{mode:0o700});
  process.env.PATH=path+':'+origin;
  const input={githubDelivery:true,repositories:[{kind:'code',path:'team/api',branch:'main'}],
    branchPolicy:{skill:KICKOFF_POLICY,version:'1'}};
  const job=task(input);
  const open=j=>prepareGithub({...isolate(path,j),home:path},j);
  const scope=await open(job);
  submit(scope);
  const discussion=await finish(scope);
  const output=JSON.parse(discussion.output);
  assert.deepEqual(output.github,[[head,head]]);
  assert.equal(git(repo,'for-each-ref','--format=%(refname)','refs/heads/steer/'),'');
  assert.equal(existsSync(join(path,'writes')),false);
  writeFileSync(join(scope.cwd,'code/team/api/ignored.txt'),'ignored');
  await assert.rejects(finish(scope),/只读/);
  assert.equal(existsSync(join(path,'writes')),false);
  const dev=task({...input,task:scope.task,kickoff:false,step:1,config:{key:8,type:'rd.develop'},codeDelivery:1,
    branchPolicy:{skill:'@role/steer-branch-management',version:'1',heads:output.github}});
  dev.context.events[0].id='steer-24';
  const work=await open(dev);
  assert.equal(work.repos[0].before,head);
  assert.equal(readFileSync(join(path,'writes'),'utf8'),'push\n');
  for(const outcome of [undefined,'completed']){
    submit(work,{outcome,evidence:'没有开发规范，需要补齐'},'核对.txt');
    assert.match(check(work).stderr,/开发证据/);
    await assert.rejects(finish(work),/开发证据/);
  }
  submit(work,{outcome:'blocked',summary:'缺少开发规范',evidence:'没有开发规范，需要补齐'},'code/team/api/草稿.jsx','draft');
  assert.equal(check(work).status,0);
  const blocked=JSON.parse((await finish(work,'缺少开发规范')).output);
  assert.equal(blocked.outcome,'blocked');
  assert.equal(blocked.codeRepository,undefined);
  assert.equal(blocked.evidence,'没有开发规范，需要补齐');
  assert.deepEqual(blocked.github,[[head,head]]);
  assert.equal(readFileSync(join(work.doc,work.event,'code/team/api/草稿.jsx'),'utf8'),'draft');
  // 重试交付时不能洗掉既有阻塞，也不能把原任务目录中被改写的结果清单晋升为通过。
  const retry=task({...dev.development,attempt:2,deliveryOnly:'24',handoff:{version:'1',resumeFrom:'24'},
    branchPolicy:{...dev.development.branchPolicy,skill:'@role/steer-delivery-recovery'}});
  retry.context.events[0].id='steer-25';
  const restored=await open(retry);
  const summary=restoreDelivery(restored);
  assert.equal(JSON.parse((await finish(restored,summary)).output).outcome,'blocked');
  const original=JSON.parse(readFileSync(join(work.cwd,work.name),'utf8'));
  writeFileSync(join(work.cwd,work.name),JSON.stringify({...original,outcome:'completed'}));
  const tampered=await open(retry);
  assert.throws(()=>restoreDelivery(tampered),/归档/);
  assert.equal(readFileSync(join(path,'writes'),'utf8'),'push\n');
  assert.equal(git(repo,'rev-parse','refs/heads/steer/'+scope.task+'/code'),head);

  const review=task({...dev.development,codeDelivery:undefined,codeReview:1,config:{key:32,type:'rd.review'}});
  review.context.events[0].id='steer-28';
  const codeReview=await open(review);
  const cause={summary:'需本人确认验收范围',evidence:'现有文档中的验收范围互相冲突'};
  submit(codeReview,{...cause,outcome:'completed'},'核对.txt');
  assert.match(check(codeReview).stderr,/ownerKeys/);
  submit(codeReview,{...cause,outcome:'needs_input'},'核对.txt');
  assert.equal(check(codeReview).status,0);
  const stopped=JSON.parse((await finish(codeReview,cause.summary)).output);
  assert.equal(stopped.outcome,'needs_input');
  assert.equal(stopped.evidence,cause.evidence);
  assert.equal(stopped.codeRepository,undefined);
  assert.deepEqual(stopped.github,[[head,head]]);
  assert.equal(readFileSync(join(path,'writes'),'utf8'),'push\n');

  const rev=task({...dev.development,codeDelivery:undefined,config:{key:51,type:'rd.plan'},review:{mode:'revise',items:['修改需求正文']}});
  rev.context.events[0].id='steer-27';
  const revision=await open(rev);
  submit(revision,{outcome:'blocked',summary:'缺少原始稿',evidence:'未找到用户提供的原始稿'},'核对.txt');
  assert.equal(check(revision).status,0);
  const result=JSON.parse((await finish(revision,'缺少原始稿')).output);
  assert.equal(result.outcome,'blocked');
  assert.equal(result.handoff.resolution,undefined);
  assert.deepEqual(result.github,[[head,head]]);
  assert.equal(readFileSync(join(path,'writes'),'utf8'),'push\n');

  const follow=task({...input,task:scope.task,kickoff:false,attempt:2,
    previous:[{step:0,event:scope.event,output:discussion.output}],
    branchPolicy:{skill:'@role/steer-branch-management',version:'1',heads:output.github}});
  follow.context.events[0].id='steer-26';
  const normal=await open(follow);
  assert.equal(readFileSync(normal.readSet.files[0].local,'utf8'),'已有列表可作参考');
  submit(normal,{handoff:[{event:scope.event,note:'依据已确认的列表交互样例撰写需求'}],
    evidence:'已核对现有列表和用户要求'},'code/team/api/需求分析.md');
  assert.equal(check(normal).status,0);
  const next=JSON.parse((await finish(normal,'已完成需求分析')).output);
  assert.notEqual(next.github[0][1],head);
  assert.equal(git(repo,'rev-parse','refs/heads/steer/'+scope.task+'/code'),next.github[0][1]);

  // 旧任务已有成果。新讨论不修改旧分支、旧归档或本机对旧任务的仓库锁定记录。
  const refs=()=>git(repo,'for-each-ref','--format=%(refname) %(objectname)','refs/heads/');
  const before=refs(),writes=readFileSync(join(path,'writes'),'utf8');
  const oldFiles=[join(path,'steer-node/branch-pins/'+scope.task+'.json'),join(scope.doc,'progress.xml')];
  const snapshots=oldFiles.map(file=>readFileSync(file));
  const alignedJob=task({...input,task:scope.task,alignment:{...alignment,parent:'26'},
    branchPolicy:{skill:KICKOFF_POLICY,version:'1',heads:next.github}});
  alignedJob.context.events[0].id='steer-29';
  const pass=await open(alignedJob);
  submit(pass,{evidence:JSON.stringify(aligned)});
  assert.equal(check(pass).status,0);
  const suggestion=JSON.parse((await finish(pass,'建议从交互确认继续')).output);
  assert.deepEqual(suggestion.github,[[next.github[0][1],next.github[0][1]]]);
  assert.equal(pass.task,scope.task);
  assert.ok(pass.doc.startsWith(join(path,'.steer-discussions','29')+'/'));
  writeFileSync(join(pass.cwd,'code/team/api/列表.jsx'),'误写');
  await assert.rejects(finish(pass),/只读/);
  assert.equal(refs(),before);
  assert.equal(readFileSync(join(path,'writes'),'utf8'),writes);
  assert.deepEqual(oldFiles.map(file=>readFileSync(file)),snapshots);
});
