import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {qualityIssue,qualityRules,phaseFileIssue} from '../steer-engine-management/development-preflight.mjs';
import {confirmQuality,qualityGuide} from '../steer-engine-management/rd-quality.mjs';

const id=randomUUID(), title='客户端岗位范围待核实', event='123456', head='a'.repeat(40);
const input=()=>({
  mode:'auto',attempt:3,step:5,config:{ask:false,key:9,stepType:'rd.develop'},authorizedAction:false,
  feedback:'',scopeCheckVersion:1,clientScopeReview:{version:1,event,id},githubDelivery:true,codeDelivery:1,
  branchPolicy:{skill:'@role/steer-branch-management',heads:[[head,head]],sourceEvent:event},
  handoff:{version:1},workDraft:{projectId:randomUUID()},repositories:[{kind:'docs',branch:'develop'}],
  pullRequestReviews:{version:1,event:'123400',items:[{number:5,base:'develop',index:0}]},
  quality:{version:1,kind:'general',development:true,due:[{id,title,kind:'general',action:'复核岗位范围'}],targets:[]}
});
const evidence='逐个核对本轮文档改动，没有客户端入口和客户端源文件变更';
const result=()=>({
  outcome:'completed',evidence:JSON.stringify({implementation:'notApplicable',detail:id+' '+evidence}),
  quality:{version:1,items:[{id,title,kind:'general',status:'RESOLVED',evidence}]}
});
const file={name:'范围.txt',content:id+'\n'+evidence};
test('客户端对误派的文档问题只能核对同一编号，清单和第一份文件均需有实查记录',()=>{
  const a=input(),m=result(),rules=qualityRules(a);
  assert.equal(qualityIssue(m,rules),undefined);
  assert.equal(phaseFileIssue(m,rules,file.name,file.content),undefined);
  assert.match(qualityGuide(a),/客户端岗位范围/);
  assert.doesNotThrow(()=>confirmQuality(a,m,{...m,files:[file]}));
  for(const content of ['',id,evidence])assert.throws(()=>confirmQuality(a,m,{...m,files:[{...file,content}]}));
  for(const change of [r=>r.quality.items[0].title='替换原问题',r=>r.quality.items[0].id=randomUUID(),
      r=>r.quality.items[0].evidence='另写一句未经证明的结果',r=>r.quality.items.length=0,
      r=>r.quality.items.push({...r.quality.items[0],id:randomUUID()}),
      r=>r.evidence=JSON.stringify({implementation:'notApplicable',detail:evidence})]){
    const r=result();change(r);
    assert.ok(qualityIssue(r,rules));
  }
});
test('普通交接、指定返工、变更过的仓库或额外待办不可声明不涉及',()=>{
  const a=input();delete a.clientScopeReview;
  assert.match(qualityIssue(result(),qualityRules(a)),/有待办/);
  for(const change of [r=>r.clientScopeReview.event='11',r=>r.clientScopeReview.id=randomUUID(),
      r=>r.scopeCheckVersion=0,r=>r.feedback='指定修改',r=>r.config.key=8,r=>r.config.ask=true,
      r=>r.returnToReview=8,r=>r.retryStep=true,r=>r.workDraft.resumeFrom='101',r=>r.authorizedAction=true,
      r=>r.repositories[0].kind='code',r=>r.branchPolicy.heads[0][0]='b'.repeat(40),
      r=>r.quality.due.push({...r.quality.due[0],id:randomUUID()}),r=>r.quality.due[0].live=true,
      r=>r.pullRequestReviews.items.push({...r.pullRequestReviews.items[0]})]){
    const r=input();change(r);assert.throws(()=>qualityRules(r));
  }
});
