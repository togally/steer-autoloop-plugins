import test from 'node:test';
import assert from 'node:assert/strict';
import {qualityRules,qualityIssue,phaseFileIssue} from '../steer-engine-management/development-preflight.mjs';
import {qualityGuide,confirmQuality} from '../steer-engine-management/rd-quality.mjs';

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
