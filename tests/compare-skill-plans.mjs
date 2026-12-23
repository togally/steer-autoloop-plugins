// 自愿运行的真实模型对照实验。只用隔离的冻结副本，禁止写回目录，预期答案只在任务外核对。
// 用法：node tests/compare-skill-plans.mjs <快照目录> <已核对的文件摘要> <新报告路径>
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadCatalog} from '../steer-engine-management/lab/nacos.mjs';
import {projectHooks} from '../steer-engine-management/lab/project.mjs';
import {runTurn} from '../steer-engine-management/lab/codex.mjs';
import {dir,store,hash} from '../steer-engine-management/lab/files.mjs';

const [root,pin,out]=process.argv.slice(2);
assert.ok(root&&pin&&out,'需指定冻结目录、文件摘要和新报告路径');
const snapshot=await loadCatalog({cacheDir:realpathSync(root),env:{STEER_LAB_RD_SNAPSHOT_SHA256:pin}});
const text='给小书店做一个能在 iPhone 查书的工具，店主电脑上独立运行的 Java 服务提供书目，留一份给接手人的使用说明。只在本地演练。';
const results=[];
for(const [label,clause] of [
  ['snapshot',''],
  ['one','新接入项目的全部源代码和使用说明必须同在一个 Git 仓库内，各组件按目录组织。'],
  ['separate','新接入项目的独立可运行组件每个各自维护一个 Git 仓库。说明材料还必须有自己的独立 Git 仓库。']
]){
  const catalog=structuredClone(snapshot);
  const lead=catalog.roles.find(r=>r.promptKey==='steer-lead-role');
  const skill=lead.skills.find(s=>s.name==='steer-lead-practice');
  if(clause){
    const body=skill.body.replace(/项目接入时.*?。/,clause);
    assert.notEqual(body,skill.body,'冻结版手册变化，需人工核对测试材料');
    skill.body=body;
    skill.version='sha256:'+hash(body);
    catalog.revision=hash(body).slice(0,12);
    catalog.source='synthetic';
  }
  const task={id:randomUUID(),lead:lead.name,catalog,threads:{},scope:'rehearsal',
    messages:[{role:'user',text,automated:true}],inputSeq:1};
  const home=realpathSync(mkdtempSync(join(tmpdir(),'lab-contrast-')));
  const started=Date.now(),env={...process.env,STEER_LAB_HOME:home},turns=[];
  const invoke=async o=>{
    assert.equal(o.readOnly,true);
    const start=Date.now();
    const r=await runTurn({...o,env});
    turns.push({stage:o.independent?'review':'plan',ms:Date.now()-start});
    return r;
  };
  try{
    const cwd=dir(join(home,'tasks',task.id,'work'));
    store(join(home,'project.json'),{version:1,instructions:'本机离线试验，禁止外部发布。'});
    const p=await projectHooks(home).prepareProject({task,cwd,invoke,save(){},signal:AbortSignal.timeout(300000)});
    const evidence={label,clause,turns,source:catalog.source,skill:skill.name,version:skill.version,
      revision:catalog.revision,input:hash(text),ms:Date.now()-started,repos:p.repositories.map(r=>[r.path,r.targets]),
      verified:p.receipt.verified,references:p.basis.skills.map(s=>s.name),status:p.basis.review.verdict};
    results.push(evidence);
    console.log(label,evidence.status,evidence.verified.join(', '),evidence.ms);
  }catch(e){
    console.error(label,e.message);
    results.push({label,turns,error:e.message});
  }finally{
    rmSync(home,{recursive:true,force:true,maxRetries:2});
  }
}
writeFileSync(out,JSON.stringify({text,results},null,2),{mode:0o600,flag:'wx'});
for(const row of results){
  assert.equal(row.status,'pass');
  assert.ok(row.references.includes(row.skill),'未引用主管手册');
  assert.deepEqual(row.repos.flatMap(([,targets])=>targets.map(t=>t.tool)).sort(),['docs','ios','java']);
  if(row.label==='one')assert.equal(row.verified.length,1);
  if(row.label==='separate')assert.equal(row.verified.length,3);
}
