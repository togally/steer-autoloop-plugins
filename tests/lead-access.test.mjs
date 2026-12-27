import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {PrimaryWorker} from '../steer-engine-management/lab/worker.mjs';
import {planProject} from '../steer-engine-management/lab/planning.mjs';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {digest,execute} from '../steer-engine-management/lab/lead.mjs';

const catalog={roles:['lead','docs','qa','review'].map(name=>({
  name,promptKey:'steer-'+name+'-role',prompt:'按职责协作',promptVersion:'1',skills:[]
}))};
const rules=Object.freeze([
  '仅向分配仓库写入源码。Worker 自行管理本地 Git，不在模型中执行 Git。真实样本、凭据和安装包不进入仓库。.reference 内为用户原型和输入，只读，不得照搬到源码仓。',
  '保留原文档结构。'
]);
const ask='需要确认\nLAB {"action":"ask"}';

function fixture(t,scope='formal'){
  const cwd=realpathSync.native(mkdtempSync(join(tmpdir(),'lead-access-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  mkdirSync(join(cwd,'docs'));
  const task={scope,lead:'lead',catalog,protocol:2,status:'running',threads:{},inputSeq:1,version:0,checks:0,
    files:[],pending:[],agents:[],messages:[{role:'user',text:'读取项目源码并生成文档'}],
    project:{mode:scope,delivery:'files',parts:['docs'],rules,repositories:[{path:'docs',targets:[{tool:'docs',dir:'.'}]}]}};
  const run=(leadAccess,respond)=>execute({task,cwd,leadAccess,signal:new AbortController().signal,
    save(){},stream(){},control(){},verifyProject:async()=>({status:'pass',summary:'已检查文档'}),
    invoke:async args=>{
      const role=args.prompt.match(/^岗位 (\S+) /m)?.[1];
      return {threadId:role,text:respond(role,args)};
    }});
  return {task,cwd,run};
}

test('正式主岗可直接写入和委派，源码副本不交付，原单规则与其他岗位权限不变',async t=>{
  const {task,cwd,run}=fixture(t);
  const calls=[];
  await run(true,(role,{prompt,readOnly,leadAccess})=>{
    calls.push(role);
    if(role==='lead'){
      assert.equal(readOnly,false);
      assert.equal(leadAccess,true);
      assert.doesNotMatch(prompt,/自己只读|禁止联网、Git|产生文件必须委派可写岗位|不在模型中执行 Git/);
      assert.match(prompt,/保留原文档结构/);
      if(calls.length>1)return '送审\nLAB {"action":"review"}';
      mkdirSync(join(cwd,'.sources','app'),{recursive:true});
      writeFileSync(join(cwd,'.sources','app','app.js'),'source');
      writeFileSync(join(cwd,'docs','README.md'),'项目说明');
      return '补充使用方法\nLAB {"action":"delegate","jobs":[{"role":"docs","goal":"补充指南","write":true}]}';
    }
    assert.ok(!leadAccess);
    assert.match(prompt,/禁止联网、Git/);
    assert.equal(readOnly,role!=='docs');
    if(role==='docs'){
      assert.deepEqual(task.files.map(f=>f.name),['docs/README.md']);
      writeFileSync(join(cwd,'docs','guide.md'),'使用方法');
      return '已补充指南';
    }
    assert.equal(role,'review');
    return '核对通过\nLAB PASS';
  });
  assert.deepEqual(calls,['lead','docs','lead','review']);
  assert.deepEqual(task.project.rules,rules);
  assert.deepEqual(task.files.map(f=>f.name).sort(),['docs/README.md','docs/guide.md']);
  assert.equal(task.workOwners.find(f=>f.path==='docs/README.md')?.role,'lead');
  assert.equal(task.workOwners.find(f=>f.path==='docs/guide.md')?.role,'docs');
  assert.equal(task.status,'review');
  assert.equal(task.reviewDigest,digest(task.files));
});

test('同一节点的不同正式任务沿用本机授权，独立立项复核仍然只读',async t=>{
  const {cwd:home}=fixture(t);
  const calls=[];
  const worker=new PrimaryWorker({home,production:true,leadAccess:true,notify(){},readCatalog:async()=>catalog,
    prepareProject:options=>planProject(options,{production:true,revision:'v1',rules,cfg:{instructions:'核对文档'},
      validatePlan:p=>p,inheritBaseline:()=>[]}),verifyProject:async()=>assert.fail(),
    invoke:async({cwd,readOnly,leadAccess,independent,prompt,threadId,outputSchema})=>{
      calls.push({cwd,readOnly,leadAccess,independent});
      if(independent)return {threadId:'audit',text:JSON.stringify({verdict:'pass',reason:'符合要求'})};
      if(!outputSchema){
        assert.equal(threadId,'main');
        return {threadId,text:ask};
      }
      assert.doesNotMatch(prompt,/禁止写文件|不在模型中执行 Git/);
      const plan={repositories:[{path:'docs',purpose:'说明',branch:'main',targets:[{tool:'docs',dir:'.'}]}],
        basis:{reason:'单独文档',skills:[]},checklist:['核对入口']};
      return {threadId:'main',text:JSON.stringify(plan)};
    }});
  await worker.init();
  for(const name of ['甲','乙']){
    const id=randomUUID();
    await worker.handle({action:'task.start',id,scope:'formal',text:'编写文档',expires:Date.now()+30000,
      assignment:{projectId:randomUUID(),projectName:name}});
    await worker.active.get(id).done;
    const task=worker.tasks.get(id);
    assert.equal(task.status,'waiting',task.error);
    assert.deepEqual(task.project.rules,rules);
  }
  assert.equal(new Set(calls.map(c=>c.cwd)).size,2);
  assert.deepEqual(calls.map(c=>[c.readOnly,!!c.leadAccess]),Array(2).fill([[false,true],[true,false],[false,true]]).flat());
  await worker.close();
});

test('正式主岗写入后直接提问也立即登记成果',async t=>{
  const {task,cwd,run}=fixture(t);
  await run(true,()=>{
    writeFileSync(join(cwd,'docs','notes.md'),'待确认');
    return ask;
  });
  assert.equal(task.status,'waiting');
  assert.deepEqual(task.files.map(f=>f.name),['docs/notes.md']);
});

test('未授权正式任务、演练和独立试验的主岗保持只读，任务资料不能提权',async t=>{
  for(const [scope,access] of [['formal',undefined],['formal',false],['formal','true'],['rehearsal',true],['trial',true]]){
    const {task,run}=fixture(t,scope);
    task.assignment={leadAccess:true};
    await run(access,(role,{prompt,readOnly,leadAccess})=>{
      assert.equal(role,'lead');
      assert.equal(readOnly,true);
      assert.ok(!leadAccess);
      assert.match(prompt,/禁止联网、Git/);
      return ask;
    });
    assert.equal(task.status,'waiting');
  }
});
