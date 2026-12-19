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
