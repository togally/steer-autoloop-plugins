import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {dir,hash,load,manifest,store} from '../steer-engine-management/lab/files.mjs';
import {bindExisting,existingHooks} from '../steer-engine-management/lab/existing.mjs';
import {PrimaryWorker} from '../steer-engine-management/lab/worker.mjs';

// 替身只负责模型、Git 传输和外部测试回执，真实执行本机授权、原单恢复、规划校验与证据核对。
const rows=[
  {repository:'org/app',path:'app',base:'1'.repeat(40),head:'2'.repeat(40),tool:'ios',target:'iPhone'},
  {repository:'org/site',path:'site',base:'3'.repeat(40),head:'4'.repeat(40),tool:'web',target:'.'}
];
const specs=rows.map(r=>r.repository+'@'+r.base+':'+r.tool+':'+r.target);
const modelPlan={
  repositories:rows.map(r=>({path:r.path,branch:'develop',purpose:'维护 '+r.path,targets:[{tool:r.tool,dir:r.target}]})),
  basis:{reason:'应用和网站分别维护与实测',skills:[]},checklist:['手机和网站独立启动'],context:'保留原有行为'
};
function fixture(t){
  const home=realpathSync.native(mkdtempSync(join(tmpdir(),'steer-existing-integration-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const id=randomUUID(),root=dir(join(home,'tasks',id)),cwd=dir(join(root,'work')),file=join(root,'task.json');
  const assignment={projectId:randomUUID(),projectName:'demo',
    repositories:rows.map(({repository})=>({kind:'code',path:repository,branch:'develop'}))};
  const catalog={revision:'r1',roles:['lead','qa','review','app','site'].map(name=>
    ({name,promptKey:'steer-'+name+'-role',prompt:'仅按原单执行',promptVersion:'v1',skills:[]}))};
  const task={id,scope:'formal',protocol:2,assignment,catalog,lead:'lead',status:'failed',phase:'待接入',
    error:'项目规划未通过，仓库验证目标无效',title:'拆分工程',messages:[{role:'user',text:'将应用和网站分仓维护'}],
    inputSeq:1,version:0,threads:{lead:'old'},agents:[],files:[],requests:{},pending:[],checks:0,
    planningDraft:{config:'旧配置',fields:{context:'旧方案'},issues:[{name:'repositories',reason:'仓库验证目标无效'}]}};
  store(file,task);
  store(join(home,'project.json'),{version:1,instructions:'仅交付本机仓库候选，禁止外发。'});
  const calls={checkout:[],stage:[],turns:[],commit:[],fallback:[]};
  const git={
    async checkoutBase({repository,branch,base,destination,gitDir}){
      const r=rows.find(x=>x.repository===repository);
      assert.equal(branch,'develop');
      assert.equal(base,r.base);
      assert.equal(destination,join(cwd,r.path));
      calls.checkout.push(repository);
      dir(gitDir);
      writeFileSync(join(dir(join(destination,r.target)),'file.txt'),'原始源码',{flag:'wx'});
      return {base};
    },
    async commitCandidate({destination,base,files}){
      const r=rows.find(x=>x.base===base);
      assert.equal(destination,join(cwd,r.path));
      assert.deepEqual(files,manifest(destination));
      calls.commit.push(r.repository);
      return {head:r.head,changed:true};
    },
    async stageCandidate({repository,branch,base,head,taskId}){
      const r=rows.find(x=>x.repository===repository);
      assert.deepEqual([taskId,branch,base,head],[id,'develop',r.base,r.head]);
      calls.stage.push(repository);
      return {branch:'steer/task-'+taskId+'-'+head.slice(0,12),head};
    }
  };
  const fallback={
    async prepareProject(){calls.fallback.push('prepare');return {mode:'new'};},
    async verifyProject(){calls.fallback.push('verify');return {status:'pass',summary:'独立新项目'};}
  };
  fallback.verifyProject.supportsHandoff=true;
  const hooks=()=>existingHooks(home,fallback,git);
  const args={task,cwd,signal:new AbortController().signal,save:()=>store(file,args.task),
    invoke:async ({independent,readOnly})=>{
      assert.equal(readOnly,true);
      calls.turns.push(independent?'review':'plan');
      return independent?{threadId:'reviewer',text:JSON.stringify({verdict:'pass',reason:'两端均列出'})}:
        {threadId:'owner',text:JSON.stringify(modelPlan)};
    }};
  async function prepare(){
    await bindExisting(file,'gh',specs);
    args.task=load(file);
    args.task.status='running';
    args.task.project=await hooks().prepareProject(args);
    args.save();
    return args.task.project;
  }
  function changed(){
    for(const r of rows)writeFileSync(join(cwd,r.path,r.target,'file.txt'),'分仓后 '+r.path);
    args.task.files=manifest(cwd);
    args.save();
  }
  function verify(){
    return hooks().verifyProject({...args,files:manifest(cwd)});
  }
  function receipt(edit=()=>{},external=false){
    const digest=hash(JSON.stringify(manifest(cwd)));
    const proof={taskId:id,input:1,version:0,digest,status:'pass',results:rows.map(({repository,base,head,tool})=>
      ({repository,base,head,checks:[{name:tool,digest:hash(tool)}]}))};
    edit(proof);
    const dest=external?join(home,'proof.json'):join(root,'proof-'+digest+'.json');
    store(dest,proof);
    if(external)return spawnSync(process.execPath,
      [join(import.meta.dirname,'..','steer-engine-management','lab','existing.mjs'),'proof',file,dest],
      {encoding:'utf8',timeout:30000,cwd:home});
  }
  return {home,calls,args,hooks,file,cwd,git,prepare,changed,verify,receipt};
}

test('失败原单接入两个既有仓，经独立复核后等待跨端证据，恢复不覆盖在途修改',async t=>{
  const f=fixture(t),{args,calls}=f;
  const project=await f.prepare();
  assert.deepEqual(calls.turns,['plan','review']);
  assert.equal(project.delivery,'existing');
  assert.equal(args.task.previousPlanning.thread,'old');
  assert.equal(args.task.previousPlanning.draft.fields.context,'旧方案');
  assert.equal(args.task.threads.lead,'owner');
  assert.deepEqual(project.parts,['app','site']);
  assert.deepEqual(calls.checkout,rows.map(r=>r.repository));
  f.changed();
  const wait=await f.verify();
  assert.equal(wait.status,'skip',wait.summary);
  assert.deepEqual(calls.stage,rows.map(r=>r.repository));
  assert.deepEqual(args.task.candidate.repositories,rows.map(({repository,base,head})=>({repository,base,head,branch:'develop'})));
  args.task.status='failed';
  args.save();
  const wrong=f.receipt(p=>p.results.pop(),true);
  assert.equal(wrong.status,1,wrong.stderr);
  assert.match(wrong.stderr,/回执/);
  const imported=f.receipt(undefined,true);
  assert.equal(imported.status,0,imported.stderr);
  args.task=load(f.file);
  args.task.status='running';
  args.task.project=await f.hooks().prepareProject({...args,invoke:()=>assert.fail('恢复不应重复规划')});
  assert.deepEqual(calls.checkout,rows.map(r=>r.repository));
  for(const r of rows)assert.equal(readFileSync(join(f.cwd,r.path,r.target,'file.txt'),'utf8'),'分仓后 '+r.path);
  const done=await f.verify();
  assert.equal(done.status,'pass',done.summary);
  assert.equal(done.planDigest,project.planDigest);
  assert.deepEqual(done.commits,rows.map(r=>({path:r.path,sha:r.head})));
  assert.equal(args.task.id,load(f.file).id);
  assert.deepEqual(calls.fallback,[]);
});

test('两仓必须同时匹配原单、轮次、摘要、候选提交和日志回执',async t=>{
  const f=fixture(t);
  await f.prepare();
  f.changed();
  assert.equal((await f.verify()).status,'skip');
  for(const edit of [
    p=>p.results.pop(),p=>p.results[1]=p.results[0],p=>p.results[0].head='5'.repeat(40),
    p=>p.results[0].base='6'.repeat(40),p=>p.results[0].repository='org/other',
    p=>p.results[1].checks=[],p=>p.results[0].checks[0].digest='bad',
    p=>p.taskId=randomUUID(),p=>p.input++,p=>p.version++,p=>p.digest='0'.repeat(64),p=>p.status='failed'
  ]){
    f.receipt(edit);
    await assert.rejects(f.verify(),/实测回执/,edit.toString());
  }
  assert.deepEqual(f.calls.stage,rows.map(r=>r.repository));
  f.receipt();
  assert.equal((await f.verify()).status,'pass');
});

test('原单只能绑定已登记仓库的完整基准，不能替换已有工作区或覆盖本机授权',t=>{
  const f=fixture(t);
  const bind=specs=>bindExisting(f.file,'gh',specs);
  assert.throws(()=>bind([specs[0],specs[0]]),/唯一登记/);
  assert.throws(()=>bind([specs[0].replace('org/app','org/other')]),/唯一登记/);
  assert.throws(()=>bind([specs[0].replace(rows[0].base,'1234')]),/完整提交/);
  const marker=join(f.cwd,'work.txt');
  writeFileSync(marker,'保留修改');
  assert.throws(()=>bind(specs),/既有成果/);
  assert.equal(readFileSync(marker,'utf8'),'保留修改');
  const empty=fixture(t);
  bindExisting(empty.file,'gh',specs);
  assert.throws(()=>bindExisting(empty.file,'gh',specs.slice(0,1)),/EEXIST/);
});

test('检出基准错误、单仓未改、候选分支 SHA 错误均不能交付',async t=>{
  const invalid=fixture(t);
  invalid.git.checkoutBase=async()=>({base:'0'.repeat(40)});
  await assert.rejects(invalid.prepare(),/绑定无效/);
  assert.equal(invalid.args.task.project,undefined);
  const f=fixture(t);
  await f.prepare();
  f.changed();
  const commit=f.git.commitCandidate;
  f.git.commitCandidate=async opts=>({...await commit(opts),changed:opts.repository!=='org/site'});
  const same=await f.verify();
  assert.equal(same.status,'fix');
  assert.match(same.summary,/site/);
  assert.deepEqual(f.calls.stage,[]);
  f.git.commitCandidate=commit;
  f.git.stageCandidate=async()=>({head:'9'.repeat(40)});
  await assert.rejects(f.verify(),/提交不符/);
  assert.equal(f.args.task.candidate,undefined);
});

test('无授权清单的新任务走原有立项与验证，项目资料本身不能触发 Git 访问',async t=>{
  const {args,hooks,calls}=fixture(t);
  args.task.status='running';
  args.task.project=await hooks().prepareProject(args);
  assert.equal(args.task.project.mode,'new');
  assert.equal((await hooks().verifyProject({...args,files:[]})).summary,'独立新项目');
  assert.deepEqual(calls,{checkout:[],stage:[],turns:[],commit:[],fallback:['prepare','verify']});
});

test('正式 Worker 从原单续办，两岗分仓写入，实测前暂停，导入后重启只审查本版',async t=>{
  const f=fixture(t),{task}=f.args;
  bindExisting(f.file,'gh',specs);
  const jobs=rows.map(r=>({role:r.path,goal:'修改 '+r.path,write:true}));
  const actions=[];
  async function invoke(options){
    const {threadId,prompt,readOnly}=options;
    if(options.outputSchema)return f.args.invoke(options);
    if(threadId==='owner'){
      const plan=actions.length?{action:'review'}:{action:'delegate',jobs};
      actions.push(plan.action);
      return {threadId,text:'继续原单。\nLAB '+JSON.stringify(plan)};
    }
    const role=prompt.match(/岗位 (\w+) v1/)?.[1];
    actions.push(role);
    if(role==='qa')return {threadId:'qa-check',text:'双端分别启动并核对原有行为。'};
    if(role==='review')return {threadId:'final-review',text:'核对两个候选与实测回执。\nLAB PASS'};
    const r=rows.find(x=>x.path===role);
    assert.equal(readOnly,false);
    writeFileSync(join(f.cwd,r.path,r.target,'file.txt'),'候选 '+role);
    return {threadId:role,text:'本仓修改完成'};
  }
  async function resume(){
    const worker=new PrimaryWorker({home:f.home,invoke,notify(){},readCatalog:async()=>task.catalog,production:true,...f.hooks()});
    await worker.init();
    await worker.handle({id:randomUUID(),action:'task.resume',taskId:task.id,expires:Date.now()+60000});
    await worker.active.get(task.id).done;
    return load(f.file);
  }
  const waiting=await resume();
  assert.equal(waiting.status,'failed',waiting.error);
  assert.equal(waiting.verification?.status,'skip',waiting.error);
  assert.match(waiting.error,/等待外部实测回执/);
  assert.deepEqual(actions,['delegate','qa','app','site','review']);
  assert.deepEqual(f.calls.stage,rows.map(r=>r.repository));
  const imported=f.receipt(undefined,true);
  assert.equal(imported.status,0,imported.stderr);
  const result=await resume();
  assert.equal(result.status,'review',result.error);
  assert.equal(result.version,1);
  assert.equal(result.verification.status,'pass');
  assert.equal(result.reviewDigest,waiting.candidate.digest);
  assert.equal(result.agents.at(-1).kind,'review');
  assert.deepEqual(actions,['delegate','qa','app','site','review','review']);
  assert.deepEqual(f.calls.checkout,rows.map(r=>r.repository));
  assert.deepEqual(f.calls.turns,['plan','review']);
});

test('原单按登记地址逐仓绑定，Codeup 的 SSH 与 HTTPS 不得混用助手、替换地址或复用错误回执',async t=>{
  const f=fixture(t),{task}=f.args;
  const urls=['git@codeup.aliyun.com:org/team/app.git','https://codeup.aliyun.com/org/team/site.git'];
  const ids=rows.map(r=>'codeup.aliyun.com/org/team/'+r.path);
  const bound=rows.map((r,i)=>specs[i].replace(r.repository,ids[i]));
  task.assignment.repositories=rows.map((_,i)=>({kind:'code',path:ids[i],branch:'develop',cloneUrl:urls[i]}));
  store(f.file,task);
  assert.throws(()=>bindExisting(f.file,'ssh',bound),/SSH/);
  assert.throws(()=>bindExisting(f.file,'manager',specs),/唯一登记/);
  const cfg=bindExisting(f.file,'gh',bound);
  assert.deepEqual(cfg.repositories.map(r=>r.cloneUrl),urls);
  for(const name of ['checkoutBase','commitCandidate','stageCandidate']){
    const run=f.git[name];
    f.git[name]=opts=>{
      const i=ids.indexOf(opts.repository);
      assert.equal(opts.cloneUrl,urls[i]);
      assert.equal(opts.method,i?'manager':'ssh');
      return run({...opts,repository:rows[i].repository});
    };
  }
  task.status='running';
  task.project=await f.hooks().prepareProject(f.args);
  f.changed();
  assert.equal((await f.verify()).status,'skip');
  assert.deepEqual(task.candidate.repositories.map(r=>r.cloneUrl),urls);
  const receipt=proof=>proof.results.forEach((r,i)=>Object.assign(r,{repository:ids[i],cloneUrl:urls[i]}));
  f.receipt(proof=>{receipt(proof);delete proof.results[1].cloneUrl;});
  await assert.rejects(f.verify(),/实测回执/);
  f.receipt(receipt);
  assert.equal((await f.verify()).status,'pass');
  task.assignment.repositories[0].cloneUrl='https://codeup.aliyun.com/org/team/app.git';
  await assert.rejects(f.verify(),/绑定无效/);
});
