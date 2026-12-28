import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {planProject} from '../steer-engine-management/lab/planning.mjs';
import {validatePlan} from '../steer-engine-management/lab/project.mjs';
import {reason} from '../steer-engine-management/lab/worker.mjs';

const docs=count=>Array.from({length:count},(_,i)=>({tool:'docs',dir:'chapter'+i}));
const repo=(path,targets)=>({path,branch:'develop',purpose:'待交付',targets});
const plan=repositories=>({repositories,checklist:['可查阅记录'],basis:{reason:'原项目约定',skills:[]},context:'原始取舍'});
const phone=repo('reader-app',[{tool:'ios',dir:'.'}]);
const complete=[phone,repo('reader-guide',docs(1))];
const draft=()=>({id:randomUUID(),lead:'负责人',catalog:{revision:'1',roles:[{name:'负责人',skills:[],prompt:'按需规划'}]},
  messages:[{role:'user',text:'应用和说明各一个仓库'}],threads:{}});

// 只替代模型，沿用正式规划、字段补正、独立复核与错误过滤。
const run=(task,reply)=>planProject({task,signal:new AbortController().signal,save(){},
  invoke:async options=>{
    assert.equal(options.readOnly,true);
    if(options.independent)return {threadId:'review',text:JSON.stringify({verdict:'pass',reason:'符合原要求'})};
    return {threadId:'lead',text:JSON.stringify(reply(options))};
  }
},{cfg:{instructions:'测试立项'},production:true,revision:'1',rules:[],inheritBaseline:()=>[],validatePlan});

test('规划和自动补正均约束目标数量，空列表仅重提仓库且不覆盖已通过的字段',async()=>{
  const task=draft();
  const result=await run(task,({prompt,threadId,outputSchema})=>{
    const rows=outputSchema.properties.repositories,targets=rows.items.properties.targets;
    for(const list of [rows,targets]){
      assert.equal(list.minItems,1);
      assert.equal(list.maxItems,32);
      assert.equal(list.items.additionalProperties,false);
    }
    assert.deepEqual(targets.items.required,['tool','dir']);
    assert.match(prompt,/每仓提供 1 至 32 个验证目标/);
    if(!threadId)return plan([phone,repo('reader-guide',[])]);
    assert.match(prompt,/仓库 reader-guide 有 0 个验证目标/);
    assert.deepEqual(outputSchema.required,['repositories']);
    return {repositories:complete,checklist:['不能覆盖'],context:'不能覆盖'};
  });
  assert.deepEqual(result.repositories,complete);
  assert.deepEqual(result.checklist,['可查阅记录']);
  assert.equal(result.context,'原始取舍');
  assert.deepEqual(task.planningStats.turns.map(x=>[x.stage,x.result]),
    [['plan','fields'],['patch','accepted'],['review','accepted']]);
});

test('旧版原单只保存了通用报错，重启后提示补正目标且保留已通过的内容',async()=>{
  const task=draft();
  await assert.rejects(run(task,()=>plan([phone,repo('reader-guide',docs(33))])),error=>{
    assert.match(reason(error),/仓库 reader-guide 有 33 个验证目标，每仓应有 1 至 32 个/);
    return true;
  });
  assert.equal(task.proposal,undefined);
  assert.equal(task.planningDraft.fields.repositories,undefined);
  assert.deepEqual(task.planningStats.turns.map(x=>x.stage),['plan','patch']);
  const restored=JSON.parse(JSON.stringify(task));
  restored.planningDraft.issues=[{name:'repositories',reason:'仓库验证目标无效'}];
  const result=await run(restored,({threadId,prompt,outputSchema})=>{
    assert.equal(threadId,'lead');
    assert.deepEqual(outputSchema.required,['repositories']);
    assert.match(prompt,/完整 repositories 数组/);
    assert.match(prompt,/每仓提供 1 至 32/);
    return {repositories:complete};
  });
  assert.equal(restored.planningStats.resumes,1);
  assert.equal(restored.planningDraft,undefined);
  assert.deepEqual(result.checklist,['可查阅记录']);
  assert.equal(result.basis.reason,'原项目约定');
});

test('边界、跨仓总数和新建项目网页混用均由本地复核',()=>{
  const check=repositories=>validatePlan({...plan(repositories),instructions:'测试立项'});
  assert.doesNotThrow(()=>check([repo('docs',docs(32))]));
  assert.throws(()=>check([repo('docs',[])]),/仓库 docs 有 0 个验证目标/);
  assert.throws(()=>check([phone,repo('docs',docs(32))]),/合计 33 个验证目标/);
  assert.throws(()=>check([repo('docs',docs(33))]),/仓库 docs 有 33 个验证目标/);
  assert.throws(()=>check([{...phone,kind:'code',tool:'ios'}]),/旧版/);
  assert.throws(()=>check([phone,repo('site',[{tool:'web',dir:'.'}])]),/浏览器检查.*不能与 iOS 或 Java 混合验证/);
});

test('不可信的仓库名或目标值不会出现在错误、统计或补正提示中',async()=>{
  for(const path of ['../hidden/path','github_pat_example','ghp_example','secret-test','x'.repeat(48)]){
    const task=draft();
    await assert.rejects(run(task,({threadId,prompt})=>{
      if(threadId)assert.ok(!prompt.includes(path)&&!prompt.includes('PRIVATE-VALUE'));
      return plan([phone,repo(path,'PRIVATE-VALUE')]);
    }),error=>{
      assert.match(reason(error),/第 2 个仓库需要提供验证目标数组/);
      const recorded=JSON.stringify([error.message,task.planningStats,task.planningDraft]);
      assert.ok(!recorded.includes(path)&&!recorded.includes('PRIVATE-VALUE'));
      return true;
    });
  }
});
