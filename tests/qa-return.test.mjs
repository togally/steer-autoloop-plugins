import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {qualityRules,qualityIssue,phaseFileIssue,installPreflight} from '../steer-engine-management/development-preflight.mjs';
import {qualityGuide,confirmQuality} from '../steer-engine-management/rd-quality.mjs';
import {isolate,prove} from '../steer-engine-management/development-work.mjs';

const scope={step:4,config:{type:'rd.verify',key:10,ask:false},mode:'auto',branchPolicy:{heads:[['a','b']]},
  githubDelivery:true,handoff:{},quality:{version:1,kind:'general',due:[],targets:[],repairTargets:[{step:2,name:'前端开发'}]}};
const evidence='双击提交，预期一份，实际出现两份记录';
const defect={status:'OPEN',kind:'general',title:'重复提交',evidence,suggestion:'修正按钮禁用状态，双击复测'};
const packet={outcome:'blocked',quality:{version:1,items:[defect],repairStep:2},evidence:'已复现'};
test('自动测试只向本轮指定的上游移交已复现的缺陷，原文必须在第一份文件',()=>{
  const rules=qualityRules(scope);
  assert.match(qualityGuide(scope),/repairStep/);
  assert.equal(qualityIssue(packet,rules),undefined);
  assert.ok(phaseFileIssue(packet,rules,'test.txt','其他说明'));
  assert.ok(phaseFileIssue(packet,rules,'test.html',evidence));
  const data={outcome:'blocked',files:[{name:'test.md',content:evidence}]};
  confirmQuality(scope,packet,data);
  assert.equal(data.quality.repairStep,2);
  for(const [outcome,repairStep,change] of [['completed',2,{}],['blocked',1,{}],['blocked',2,{evidence:'未知'}],
    ['blocked',2,{suggestion:'重试'}],['blocked',2,{id:'live'}],['needs_input',2,{}]]){
    assert.ok(qualityIssue({outcome,quality:{version:1,repairStep,items:[{...defect,...change}]}},
      {...rules,due:[{id:'live',kind:'general',live:true}]}));
  }
  assert.ok(qualityIssue(packet,{...rules,repairTargets:undefined}));
});
test('旧流程、手工步骤、评审、返工和未来步骤均不能主动发起返工',()=>{
  for(const patch of [{mode:'manual'},{config:{type:'rd.verify',key:10,ask:true}},{review:{}},{repair:{}},
    {step:2},{config:{type:'rd.develop',key:8,ask:false}},{authorizedAction:true},{branchPolicy:{}}]){
    assert.throws(()=>qualityRules({...scope,...patch}));
  }
});

test('已排期的核验不占用剩余名额，也不能代替本轮到期项',()=>{
  const pending={id:'q',title:'同轮检查',action:'按原稿复验',kind:'general'};
  const input={...scope,quality:{...scope.quality,scheduled:[{title:'真机实测',step:7,live:true}],due:[pending]}};
  assert.match(qualityGuide(input),/不得重复填/);
  assert.ok(qualityIssue({outcome:'completed',quality:{version:1,items:[]}},qualityRules(input)));
});

test('仓储盘点排满八个真实检查也能退回缺陷，原件和九个编号要分别复测',()=>{
  const checks=Array.from({length:8},(_,i)=>({id:'stock'+i,title:'仓储检查'+i,action:'盘点实物',kind:'general',live:true}));
  const input={...scope,config:{...scope.config,key:22},quality:{...scope.quality,due:checks}};
  const rules=qualityRules(input);
  assert.equal(qualityIssue(packet,rules),undefined);
  assert.ok(qualityIssue({...packet,quality:{version:1,items:[defect]}},rules));
  assert.ok(qualityIssue({...packet,quality:{...packet.quality,items:[defect,{...defect,title:'超出数量'}]}},rules));
  checks.push({id:'fix',kind:'general',title:'修复复核',action:'补测双击',repairRetest:true});
  const after=qualityRules(input);
  const items=checks.map(({id,title,kind,live})=>({id,title,kind,status:'RESOLVED',
    ...(live&&{verification:'INTEGRATION'}),evidence:live?'仓库逐台扫描后记录增加一次':'连续双击提交仅产生一笔单据'}));
  const done={outcome:'completed',quality:{version:1,items},evidence:'盘点完成'};
  assert.equal(qualityIssue(done,after),undefined);
  assert.ok(phaseFileIssue(done,after,'check.txt',items[0].evidence));
  assert.equal(phaseFileIssue(done,after,'check.txt',items.map(d=>d.evidence).join('\n')),undefined);
  items[0].evidence='仅用模拟器验证，未实测';
  assert.ok(qualityIssue(done,after));
  items.shift();
  assert.ok(qualityIssue(done,after));
  checks[8].live=true;
  assert.throws(()=>qualityRules(input));
});

// 额度由服务核过原 PR 返工进展再随测试单下发。清单只能提交缺陷，不能变更额度和到期项。
const earlier=['café 菜单刷新','无网重试提示',defect.title].map((title,i)=>({
  title,id:'issue'+i,action:'原始交接信息'+i,kind:'general',repairRetest:true
}));
const verifyInput=extended=>{
  const quality={...scope.quality,due:earlier.slice(0,extended?3:2)};
  if(extended){
    delete quality.repairTargets;
    quality.extendedRetest=true;
  }else quality.newDefectOnly=true;
  return {...scope,task:randomUUID(),attempt:4,handoff:{version:'1'},ledger:[],previous:[],authorizedAction:false,
    branchPolicy:{heads:[['a'.repeat(40),'b'.repeat(40)]]},quality};
};
const completed=due=>({outcome:'completed',evidence:'原项逐一实测',quality:{version:1,items:due.map(({id,title,kind},i)=>
  ({id,title,kind,status:'RESOLVED',evidence:'本轮执行场景'+i+'确认交互和展示符合要求'}))}});

test('两个独立复测完成前只允许移交一个全新问题，旧编号保持普通核验和受阻路径',()=>{
  const input=verifyInput(false),rules=qualityRules(input);
  assert.match(qualityGuide(input),/只列这一个新问题/);
  assert.equal(qualityIssue(packet,rules),undefined);
  assert.equal(qualityIssue(completed(input.quality.due),rules),undefined);
  const original={...defect,id:earlier[0].id,title:earlier[0].title};
  assert.equal(qualityIssue({...packet,quality:{version:1,items:[original]}},rules),undefined);
  for(const items of [[original],[{...defect,id:earlier[1].id}],[{...defect,id:null}],[defect,original],
    [defect,{...defect,title:'另一个问题'}],[{...defect,title:earlier[1].title}],
    [{...defect,title:'  cafe\u0301菜 单　刷新  '}]]){
    const manifest={...packet,quality:{...packet.quality,items}};
    assert.match(qualityIssue(manifest,rules),/全新独立缺陷/);
    assert.throws(()=>confirmQuality(input,manifest,{outcome:'blocked',files:[{name:'test.md',content:evidence}]}),/全新/);
  }
  assert.ok(qualityIssue({...packet,quality:{...packet.quality,newDefectOnly:true}},rules));
  const legacy=structuredClone(input);
  delete legacy.quality.newDefectOnly;
  assert.ok(qualityIssue(packet,qualityRules(legacy)));
  assert.equal(qualityIssue({...packet,quality:{...packet.quality,items:[original]}},qualityRules(legacy)),undefined);
});

test('额外返工与第三次复测不能混用，旧合同、手工流程、缺失分支和无效清单均不扩容',()=>{
  for(const extended of [false,true]){
    const input=verifyInput(extended);
    for(const patch of [{mode:'manual'},{config:{...scope.config,ask:true}},{config:{...scope.config,key:9}},
      {branchPolicy:{heads:[]}},{branchPolicy:{}},{review:{}},{repair:{}},{migration:true},{returnToReview:1},
      {readOnly:true},{authorizedAction:true},{mergeRepair:{}},{codeDelivery:1}]){
      assert.throws(()=>qualityRules({...input,...patch}));
    }
    const bad=patch=>assert.throws(()=>qualityRules({...input,quality:{...input.quality,...patch}}));
    const due=input.quality.due;
    bad({newDefectOnly:true,extendedRetest:true});
    bad({[extended?'extendedRetest':'newDefectOnly']:1});
    bad({repairTargets:extended?scope.quality.repairTargets:undefined});
    bad({due:due.slice(1)});
    bad({due:[...due,{...earlier[0],title:'另一项',id:'extra'}]});
    bad({due:[{...earlier[0],title:' 无网 重试提示 '},...due.slice(1)]});
    bad({due:[{...earlier[0],id:earlier[1].id},...due.slice(1)]});
    bad({due:[{...earlier[0],live:true},...due.slice(1)]});
    if(!extended)bad({due:[...due,{...earlier[2],repairRetest:undefined}]});
    else bad({extendedRetest:undefined});
  }
});

test('第三项复测占用普通名额，十项均须回答，旧编号须保留原标题，任何缺陷都不能继续自动退回',()=>{
  const input=verifyInput(true);
  assert.match(qualityGuide(input),/最多 7 项.*最多 10 项/);
  const other=i=>({id:'more'+i,title:'普通事项'+i,kind:'general',action:'实测后回填'});
  for(let i=0;i<7;i++)input.quality.due.push(other(i));
  const rules=qualityRules(input),done=completed(input.quality.due);
  assert.equal(qualityIssue(done,rules),undefined);
  assert.ok(qualityIssue(packet,rules));
  assert.ok(qualityIssue({...packet,quality:{...packet.quality,items:[{...defect,id:earlier[2].id}]}},rules));
  const changed=structuredClone(done);
  changed.quality.items[2].title=earlier[0].title;
  assert.match(qualityIssue(changed,rules),/原标题/);
  assert.ok(qualityIssue(completed(input.quality.due.slice(1)),rules));
  assert.ok(qualityIssue({...packet,quality:{version:1,items:[defect]}},rules));
  input.quality.due.push(other(7));
  assert.throws(()=>qualityRules(input));
  assert.ok(qualityIssue(completed(input.quality.due),rules));
});

test('沙箱和实际交付同步核对新问题、三个原编号及首件原文，预检不复制任务文字',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-distinct-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for(const extended of [false,true]){
    const input=verifyInput(extended);
    const job={development:input,rule:{},context:{events:[{id:'steer-305'}]}};
    const work=isolate(root,job);
    work.readSet={files:[],index:[]};
    const {task,event,name,cwd}=work;
    installPreflight(work);
    const script=readFileSync(join(cwd,'.steer-check.mjs'),'utf8');
    for(const row of input.quality.due){
      assert.ok(!script.includes(row.title));
      assert.ok(!script.includes(row.action));
    }
    const run=(manifest,body)=>{
      const files=[{name:'复测.txt',sha256:createHash('sha256').update(body).digest('hex')}];
      writeFileSync(join(cwd,files[0].name),body);
      writeFileSync(join(cwd,name),JSON.stringify({...manifest,task,event,handoff:[],files,evidence:'已在隔离项目中逐项复测，详见报告'}));
      return spawnSync(process.execPath,['.steer-check.mjs'],{cwd,encoding:'utf8'});
    };
    const manifest=extended?completed(input.quality.due):packet;
    const contents=manifest.quality.items.map(item=>item.evidence);
    const body=contents.join('\n');
    const wrong=structuredClone(manifest);
    wrong.quality.items[0].title=earlier[1].title;
    const reason=extended?/原标题/:/全新独立缺陷/;
    assert.match(run(wrong,body).stderr,reason);
    assert.throws(()=>prove(work,'本轮核验'),reason);
    assert.match(run(manifest,contents.slice(0,-1).join('\n')||'无原文').stderr,/原文/);
    assert.throws(()=>prove(work,'本轮核验'),/原文/);
    const pass=run(manifest,body);
    assert.equal(pass.status,0,pass.stderr);
    assert.deepEqual(JSON.parse(prove(work,'本轮核验').output).quality,manifest.quality);
  }
});
