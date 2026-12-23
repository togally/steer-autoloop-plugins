import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {dir,manifest,store} from '../steer-engine-management/lab/files.mjs';
import {projectHooks,validatePlan} from '../steer-engine-management/lab/project.mjs';
import {stageCandidate} from '../steer-engine-management/lab/candidate.mjs';
import {digest} from '../steer-engine-management/lab/lead.mjs';

const goal='给小书店做手机查书工具、服务和使用说明。';
const single='本项目所有交付在一个仓库维护。';
const split='客户端、服务和说明均独立维护。';
const components=[{tool:'ios',dir:'phone'},{tool:'java',dir:'server'},{tool:'docs',dir:'guide'}];
const together=[{path:'shelf',purpose:'书店',branch:'trunk',targets:components}];
const apart=components.map(({tool,dir})=>({path:dir,purpose:dir,branch:'trunk',targets:[{dir:'.',tool}]}));
const approved={verdict:'pass',reason:'符合本项目手册'};
function fixture(t,rule=single){
  const home=realpathSync.native(mkdtempSync(join(tmpdir(),'worker-policy-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const role={name:'负责人',prompt:'确定交付',skills:[{name:'library',version:'s1',body:rule}]};
  const task={id:randomUUID(),scope:'rehearsal',lead:role.name,catalog:{revision:'r1',roles:[role]},
    inputSeq:1,messages:[{role:'user',text:goal}],threads:{}};
  const root=dir(join(home,'tasks',task.id)),cwd=dir(join(root,'work'));
  store(join(home,'project.json'),{version:1,instructions:'仅限本机'});
  const options={task,cwd,signal:new AbortController().signal,save(){}};
  const propose=(repositories,quote=rule)=>({repositories,
    basis:{reason:'按本单组织',skills:[{name:'library',quote,action:rule}]},checklist:['能查书']});
  const plan=async (answer,review=()=>approved)=>{
    const invoke=async o=>{
      assert.ok(o.readOnly);
      if(o.prompt.startsWith('继续原立项会话')){
        assert.equal(o.threadId,'owner');
        assert.ok(!o.prompt.includes(goal));
      }else assert.ok(o.prompt.includes(rule)&&o.prompt.includes(goal));
      assert.doesNotMatch(o.prompt,/代码与文档分仓|代码放对应 code 仓|文档仓在 doc|分仓清单|"branch":"develop"/);
      if(o.independent){
        assert.equal(o.threadId,undefined);
        assert.equal(existsSync(join(root,'repositories')),false);
        return {threadId:'audit',text:JSON.stringify(review(o.prompt))};
      }
      return {threadId:'owner',text:JSON.stringify(answer(o.prompt))};
    };
    task.project=await projectHooks(home).prepareProject({...options,invoke});
    return task.project;
  };
  return {home,root,task,cwd,options,plan,propose,role};
}

test('同一需求仅切换绑定手册，可以单仓或多仓。模型替身仅验证契约与建仓，不证明模型理解',async t=>{
  for(const rule of [single,split]){
    const f=fixture(t,rule);
    const p=await f.plan(prompt=>f.propose(prompt.includes(single)?together:apart));
    assert.deepEqual(p.parts,rule===single?['shelf']:['phone','server','guide']);
    assert.equal(p.basis.skills[0].version,'s1');
    assert.equal(p.basis.review.verdict,'pass');
    for(const name of p.parts)assert.ok(existsSync(join(f.root,'repositories',name+'.git','HEAD')));
    const frozen=structuredClone(p);
    f.role.skills[0].body='另一个版本';
    await assert.rejects(projectHooks(f.home).prepareProject(f.options),/立项依据/);
    assert.deepEqual(f.task.project,frozen);
  }
});

test('虚构条款、未绑定的手册和独立核对未通过的计划均不得建仓',async t=>{
  for(const why of ['假引用','其他手册','决策冲突']){
    const f=fixture(t);
    const a=f.propose(apart,why==='假引用'?split:single);
    if(why==='其他手册')a.basis.skills[0].name='unbound';
    await assert.rejects(f.plan(()=>a,()=>({verdict:'revise',reason:'手册要求不同'})),/引用|立项依据/);
    assert.ok(!existsSync(join(f.root,'repositories')));
  }
});
test('复核纠偏在建仓之前回到原主岗，原计划不残留',async t=>{
  const f=fixture(t);
  let count=0;
  const p=await f.plan(prompt=>f.propose(prompt.includes('组合有误')?together:apart),
    ()=>++count===1?{verdict:'revise',reason:'组合有误'}:approved);
  assert.equal(count,2);
  assert.deepEqual(p.receipt.verified,['shelf']);
  assert.ok(!existsSync(join(f.root,'repositories','server.git')));
});
test('拒绝越界、重叠构建目标和未知工具，允许独立说明或单端任务',()=>{
  const validate=targets=>validatePlan({repositories:[{...together[0],targets}],instructions:'隔离验证',checklist:['核查']});
  const [app,server,guide]=components;
  for(const targets of [[],[{...app,dir:'../x'}],[{...app,dir:'x\\foo'}],[{...app,dir:'AUX'}],
    [app,{...server,dir:'PHONE/api'}],[app,{...app,dir:'Phone'}],[{...guide,tool:'external'}]])
    assert.throws(()=>validate(targets));
  for(const targets of [[guide],[app],[server],[app,guide],[{...app,dir:'.'},{...guide,dir:'.'}]])
    assert.doesNotThrow(()=>validate(targets));
});

test('同仓多目录独立核验、按目标交接、联调成功后仅一个提交，收件绑定原目标和依据',async t=>{
  const f=fixture(t),{cwd,root,home,task,options}=f;
  const p=await f.plan(()=>f.propose(together));
  for(const path of ['phone','server','guide'])
    writeFileSync(join(dir(join(cwd,'shelf',path)),path+'.txt'),path);
  writeFileSync(join(cwd,'shelf','README.md'),'入口');
  const files=manifest(cwd),calls=[];
  const expect=(path,where)=>assert.deepEqual(manifest(where).map(f=>f.name),[path+'.txt']);
  const check=path=>async({cwd})=>{
    calls.push(path);expect(path,cwd);return {status:'pass',summary:'目标通过'};
  };
  const {verifyProject}=projectHooks(home,{ios:check('phone'),java:check('server'),pair:async({ios,java})=>{
    calls.push('pair');expect('phone',ios);expect('server',java);
    return {status:'pass',summary:'工具替身'};
  }});
  const partial=await verifyProject({...options,files,handoff:['shelf/phone']});
  assert.equal(partial.status,'pass');
  assert.equal(partial.commits,undefined);
  assert.deepEqual(calls,['phone']);
  const proof=await verifyProject({...options,files});
  assert.equal(proof.status,'pass');
  assert.deepEqual(calls,['phone','phone','server','pair']);
  assert.equal(proof.commits.length,1);
  assert.equal(proof.planDigest,p.planDigest);
  const done={...task,status:'review',version:1,files,reviewDigest:digest(files),
    verification:{...proof,input:1,digest:digest(files)}};
  const stage=()=>stageCandidate({home,id:task.id,version:1,ios:{},out:join(home,'exports')});
  store(join(root,'task.json'),done);
  assert.deepEqual(manifest(stage().src),files);
  store(join(root,'task.json'),{...done,verification:{...done.verification,planDigest:null}});
  assert.throws(stage,/验证目标/);
  p.repositories[0].targets[1].dir='other';
  store(join(root,'task.json'),done);
  assert.throws(stage,/立项依据/);
});
test('纯说明项目可直接用根目录短说明，空白文本不能充当文档',async t=>{
  const f=fixture(t,'只维护说明。');
  await f.plan(()=>f.propose([apart[2]]));
  const verify=()=>projectHooks(f.home).verifyProject({...f.options,files:manifest(f.cwd)});
  const note=join(f.cwd,'guide','README.md');
  writeFileSync(note,'      ');
  assert.equal((await verify()).status,'fix');
  writeFileSync(note,'检索后查看书目。');
  assert.equal((await verify()).status,'pass');
});

test('旧项目原单小修复用原仓、引用和提交历史，不重新立项或重置文档',async t=>{
  const f=fixture(t,'已有说明沿用原仓。');
  const p=await f.plan(()=>f.propose([apart[2]]));
  const {prepareProject,verifyProject}=projectHooks(f.home);
  const submit=()=>verifyProject({...f.options,files:manifest(f.cwd)});
  writeFileSync(join(f.cwd,'guide','README.md'),'初版正文');
  const first=await submit();
  assert.equal(first.status,'pass');
  const sha=first.commits[0].sha;
  f.task.messages.push({role:'user',text:'保留正文，只增加索引。'});
  f.task.inputSeq++;
  f.task.project=await prepareProject({...f.options,invoke:()=>assert.fail('普通回复不得重复立项')});
  assert.equal(f.task.project.planDigest,p.planDigest);
  assert.equal(f.task.project.repositories[0].head,sha);
  assert.deepEqual(f.task.project.parts,['guide']);
  writeFileSync(join(f.cwd,'guide','INDEX.md'),'入口见 README.md');
  const next=await submit();
  assert.equal(next.status,'pass');
  const head=next.commits[0].sha;
  const git=(...args)=>execFileSync('git',args,{cwd:join(f.root,'repositories','guide.git'),encoding:'utf8'}).trim();
  assert.equal(git('rev-parse',head+'^'),sha);
  assert.equal(git('show',head+':README.md'),'初版正文');
  assert.equal(f.task.planningStats.turns.length,2);
});

function numbered(f,clauseId){
  const answer=f.propose(together);
  answer.basis.skills=[{clauseId,action:'按约定组织'}];
  return answer;
}

test('Worker 绑定稳定条款号和版本，模型不必抄写长原文，未绑定编号不能伪造',async t=>{
  const f=fixture(t,'第一条。'+single);
  const p=await projectHooks(f.home).prepareProject({...f.options,invoke:async o=>{
    if(o.independent){
      assert.ok(o.prompt.includes(JSON.stringify(single)));
      assert.deepEqual(o.outputSchema.properties.verdict.enum,['pass','revise']);
      return {threadId:'read',text:JSON.stringify(approved)};
    }
    assert.deepEqual(o.outputSchema.properties.basis.properties.skills.items.properties.clauseId.enum,['S1.1','S1.2']);
    assert.ok(o.prompt.includes('"id":"S1.2","text":"'+single+'"'));
    return {threadId:'owner',text:JSON.stringify(numbered(f,'S1.2'))};
  }});
  assert.deepEqual(p.basis.skills,[{name:'library',version:'s1',quote:single,clauseId:'S1.2',action:'按约定组织'}]);
  const wrong=fixture(t);
  await assert.rejects(wrong.plan(()=>numbered(wrong,'S2.1')),/引用/);
  assert.ok(!existsSync(join(wrong.root,'repositories')));
});
test('只补出错的手册引用，保留已接受仓库和场景，统计不携带原话或补丁',async t=>{
  const f=fixture(t);
  let prompts=[];
  const p=await f.plan(prompt=>{
    prompts.push(prompt);
    if(prompts.length===1)return numbered(f,'S1.5');
    // 故意夹带未请求的新字段，补丁不能覆盖已通过的字段。
    return {basis:{skills:[{clauseId:'S1.1',action:'按本单约定'}]},checklist:['改错'],repositories:apart};
  });
  assert.equal(prompts.length,2);
  assert.ok(prompts[1].length<prompts[0].length);
  assert.match(prompts[1],/basis\.skills/);
  assert.doesNotMatch(prompts[1],/repositories|checklist|本项目所有交付/);
  assert.deepEqual(p.parts,['shelf']);
  assert.deepEqual(p.checklist,['能查书']);
  const {turns}=f.task.planningStats;
  assert.deepEqual(turns.map(r=>[r.stage,r.result]),[['plan','fields'],['patch','accepted'],['review','accepted']]);
  assert.deepEqual(turns[0].fields,['basis.skills']);
  assert.ok(turns.every(r=>r.ms>=0));
  assert.doesNotMatch(JSON.stringify(turns),/书店|本项目|S1\.5|按本单/);
});
test('条款数量取决于本轮手册，补正只请求未通过的字段',async t=>{
  const f=fixture(t,'管理约定。'.repeat(18));
  const p=await projectHooks(f.home).prepareProject({...f.options,invoke:async o=>{
    if(o.independent)return {threadId:'review',text:JSON.stringify(approved)};
    const answer=numbered(f,'S1.1');
    answer.basis.skills=Array.from({length:18},(_,i)=>({clauseId:'S1.'+(i+1),action:'遵守对应条款'}));
    if(!o.threadId)answer.checklist=[];
    else{
      assert.deepEqual(o.outputSchema.required,['checklist']);
      assert.equal(o.outputSchema.additionalProperties,false);
      return {threadId:'owner',text:JSON.stringify({checklist:['复核']})};
    }
    return {threadId:'owner',text:JSON.stringify(answer)};
  }});
  assert.equal(p.basis.skills.length,18);
  assert.deepEqual(p.checklist,['复核']);
});
test('独立复核中断、重启、回执无效时只重试复核。重启后不复用旧会话充当独立核查',async t=>{
  const f=fixture(t);
  let persisted;
  const save=()=>{persisted=JSON.stringify(f.task);};
  const hooks=projectHooks(f.home);
  await assert.rejects(hooks.prepareProject({...f.options,save,invoke:async o=>{
    if(o.independent)throw Error('测试中断');
    return {threadId:'owner',text:JSON.stringify(numbered(f,'S1.1'))};
  }}),/测试中断/);
  assert.ok(!existsSync(join(f.root,'repositories')));
  const task=JSON.parse(persisted);
  let checks=0;
  task.project=await hooks.prepareProject({...f.options,task,invoke:async o=>{
    assert.ok(o.independent);
    assert.equal(o.threadId,undefined);
    return {threadId:'auditor'+(++checks),text:checks===1?'?':JSON.stringify(approved)};
  }});
  assert.equal(checks,2);
  assert.equal(task.planningStats.resumes,1);
  assert.deepEqual(task.planningStats.turns.map(r=>r.result),['accepted','transport','invalid-verdict','accepted']);
  assert.equal(task.planningDraft,undefined);
  const plan=await hooks.prepareProject({...f.options,task,invoke:()=>assert.fail('既有方案不应再次调用模型')});
  assert.deepEqual(plan.receipt.verified,['shelf']);
});
test('复核中有新增意见时丢弃旧结果并自动纳入本次用户要求',async t=>{
  const f=fixture(t);
  let checks=0;
  const p=await f.plan(prompt=>f.propose(prompt.includes('最新约定')?together:apart),()=>{
    if(++checks===1)f.task.messages.push({role:'user',text:'最新约定请沿用项目统一仓库'});
    return approved;
  });
  assert.equal(checks,2);
  assert.equal(f.task.planningStats.invalidations,1);
  assert.equal(p.basis.inputs,2);
  assert.deepEqual(p.parts,['shelf']);
  assert.ok(!existsSync(join(f.root,'repositories','phone.git')));
});
test('恢复前更换主岗手册或项目配置必须重新立项，旧会话和草稿不可用于新约定',async t=>{
  for(const change of ['skill','config']){
    const f=fixture(t);
    const hooks=projectHooks(f.home);
    await assert.rejects(hooks.prepareProject({...f.options,invoke:async o=>{
      if(o.independent)throw Error('测试中断');
      return {threadId:'owner',text:JSON.stringify(numbered(f,'S1.1'))};
    }}),/测试中断/);
    if(change==='skill')f.role.skills[0].body=split;
    else store(join(f.home,'project.json'),{version:1,instructions:'新版本'});
    let plans=0;
    const p=await hooks.prepareProject({...f.options,invoke:async o=>{
      if(o.independent)return {threadId:'auditor',text:JSON.stringify(approved)};
      plans++;
      assert.equal(o.threadId,undefined);
      assert.ok(o.prompt.includes(change==='skill'?split:'新版本'));
      return {threadId:'new-owner',text:JSON.stringify({...numbered(f,'S1.1'),repositories:apart})};
    }});
    assert.equal(plans,1);
    assert.equal(f.task.planningStats.invalidations,1);
    assert.deepEqual(p.parts,['phone','server','guide']);
  }
});

test('网页目标按相对目录决定入口，独立检查拦截网页和原生混用',async t=>{
  const f=fixture(t);
  const one=[{...together[0],targets:[{tool:'web',dir:'client'},{tool:'docs',dir:'notes'}]}];
  const p=await f.plan(()=>f.propose(one));
  assert.equal(p.delivery,'web');
  assert.equal(p.entry,'shelf/client/index.html');
  const mixed=fixture(t);
  await assert.rejects(mixed.plan(()=>mixed.propose([...one,apart[1]])),/浏览器检查/);
  assert.ok(!existsSync(join(mixed.root,'repositories')));
});
