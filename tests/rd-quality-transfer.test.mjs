import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {qualityRules,qualityIssue} from '../steer-engine-management/development-preflight.mjs';
import {confirmQuality,qualityGuide} from '../steer-engine-management/rd-quality.mjs';

const id=randomUUID();
const sample='断线恢复后重放两页重复成交，实际只计一笔';
const due={id,title:'真实页面与服务尚未联调',kind:'general',action:'联调列表和明细',
  canTransfer:true,evidence:'当前只有原型，未接服务'};
const target={step:21,kind:'general',name:'执行测试',role:'测试工程师',remaining:1,integration:true};
const input=()=>({step:15,config:{key:8,stepType:'rd.develop'},githubDelivery:true,handoff:{},codeDelivery:1,
  quality:{version:1,kind:'java',development:true,due:[{...due}],targets:[{...target},{...target,step:22,integration:undefined}]}});
const item={status:'IMPLEMENTED',kind:'general',title:due.title,id,step:21,sample,
  evidence:'Collector.java 已支持断线补录',suggestion:'用真实页面与服务核对两笔仓位互不串联'};
const receipt=(items=[item])=>({outcome:'completed',files:[{name:'demo.png'},{name:'code/org/repo/src/Collector.java'}],
  evidence:JSON.stringify({implementation:'implemented',detail:sample}),quality:{version:1,items}});
const checks={kind:'java',passed:true};

test('普通开发可转交本轮已完成实现后的剩余实测，复用已有清单，不要求额外报告或首份文本',()=>{
  const source=input(),manifest=receipt(),data={outcome:'completed',files:manifest.files,checks};
  assert.match(qualityGuide(source),/canTransfer=true.*IMPLEMENTED/);
  assert.equal(qualityIssue(manifest,qualityRules(source)),undefined);
  confirmQuality(source,manifest,data);
  assert.equal(data.quality.items[0].id,id);
  const fresh={...item};
  delete fresh.id;
  source.quality.due=[];
  assert.equal(qualityIssue(receipt([fresh]),qualityRules(source)),undefined);
  assert.match(qualityIssue(receipt([fresh,{...fresh,title:'真机联调'}]),qualityRules(source)),/超出/);
});

test('未交代码、非实现文件、虚构的本地测试、漏报、失败或仅自报通过均不得转交',()=>{
  const source=input(),rules=qualityRules(source);
  for(const patch of [{sample:'未记录的本地检查结果'},{sample:item.evidence},{step:22},{id:randomUUID()},
    {kind:'java'},{evidence:'Collector.java 接口未实现'},{evidence:'Collector.java 单元测试失败'},
    {verification:'INTEGRATION'},{status:'DEFERRED'}]){
    assert.ok(qualityIssue(receipt([{...item,...patch}]),rules));
  }
  const resolved={id,title:due.title,status:'RESOLVED',kind:'general',evidence:'自行认为已完成'};
  assert.match(qualityIssue(receipt([resolved]),rules),/外部实测/);
  for(const patch of [{files:[]},{files:[{name:'docs/Collector.java'}]},
    {files:[{name:'code/org/repo/src/test/Collector.java'}]},{outcome:'blocked'},{evidence:'{}'}]){
    assert.ok(qualityIssue({...receipt(),...patch},rules));
  }
  for(const actual of [undefined,{kind:'browser',passed:true},{kind:'java',passed:false}]){
    assert.throws(()=>confirmQuality(source,{...receipt(),checks},{outcome:'completed',checks:actual}),/节点检查/);
  }
  const blocked={outcome:'blocked',checks:{kind:'java',passed:false}};
  confirmQuality(source,receipt(),blocked);
  assert.equal(blocked.quality,undefined);
});

test('旧派单、返工、文档岗位、重复转交和未经平台许可的事项全部拒绝',()=>{
  const source=input();
  for(const patch of [{documentationDelivery:1},{codeDelivery:undefined},{config:{key:13,type:'rd.develop'}},
    {authorizedAction:true},{review:{}},{repair:{}},{returnToReview:0},{rerunOf:'old'}]){
    assert.throws(()=>qualityRules({...source,...patch}),/派单/);
  }
  for(const patch of [{live:true},{kind:'java'},{evidence:''},{implementation:{}}]){
    const invalid=input();
    Object.assign(invalid.quality.due[0],patch);
    assert.throws(()=>qualityRules(invalid),/派单/);
  }
  delete source.quality.due[0].canTransfer;
  assert.ok(qualityIssue(receipt(),qualityRules(source)));
  delete source.quality.development;
  delete source.quality.targets[0].integration;
  assert.ok(qualityIssue(receipt(),qualityRules(source)));
});
