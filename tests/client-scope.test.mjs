import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {qualityIssue,qualityRules,phaseFileIssue} from '../steer-engine-management/development-preflight.mjs';
import {confirmQuality,qualityGuide} from '../steer-engine-management/rd-quality.mjs';

import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,realpathSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {scopeNothing,checkScopeSource} from '../steer-engine-management/rd-scope-receipt.mjs';
import {isolate,prepareGithub,deliver} from '../steer-engine-management/development-work.mjs';
import {deliverRun} from '../steer-engine-management/worker-mqtt-bridge.mjs';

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

test('空结果只对冻结的岗位核验尝试交接，拒绝后续安排和其他职责',()=>{
  const s={input:input(),repos:[{before:head,remote:head}]};
  const p={outcome:'nothing',summary:evidence,usage:{tokens:3}};
  assert.equal(scopeNothing(s,p),true);
  assert.match(qualityGuide(s.input),/首行直接写实查结果/);
  for(const change of [{outcome:'done'},{summary:''},{ask:[{}]},{events:[]},{error:'失败'},{notice:[]}]){
    assert.equal(scopeNothing(s,{...p,...change}),false);
  }
  for(const change of [{authorizedAction:true},{returnToReview:0},{repair:{}},{retryStep:true},{deliveryOnly:event},
      {scopeCheckVersion:0},{config:{key:8}},{pullRequestReviews:null},{feedback:'请修改'},{workDraft:{resumeFrom:event}}]){
    assert.ok(!scopeNothing({...s,input:{...s.input,...change}},p));
  }
  s.repos[0].remote='b'.repeat(40);
  assert.equal(scopeNothing(s,p),false);
});

test('原生 nothing 必须有新回执。重新核验查原件及两轮工作区，禁止推送',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-scope-')));
  const path=process.env.PATH,real=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  t.after(()=>{process.env.PATH=path;rmSync(root,{recursive:true,force:true});});
  const git=(...args)=>execFileSync(real,['-C',root,'-c','user.name=Test','-c','user.email=test@example.org',...args],
    {encoding:'utf8',stdio:'pipe'}).trim();
  const i=input();
  delete i.clientScopeReview;
  i.quality.due=[];
  Object.assign(i,{task:randomUUID(),repositories:[{kind:'code',path:'test/shop',branch:'develop'}],previous:[],ledger:[]});
  git('init','-b','develop','seed');
  writeFileSync(join(root,'seed','Page.ts'),'export const active = true;');
  git('-C','seed','add','.');
  git('-C','seed','commit','-m','init');
  const before=git('-C','seed','rev-parse','HEAD'),ref='refs/heads/steer/'+i.task+'/code';
  i.branchPolicy.version='1';i.branchPolicy.heads=[[before,before]];
  git('clone','--bare','seed','test/shop.git');
  git('-C','test/shop.git','update-ref',ref,'HEAD');
  writeFileSync(join(root,'git'),'#!/bin/sh\nexport GIT_ALLOW_PROTOCOL=file\ncase " $* " in *" push "*) exit 2;; esac\nexec "'+real+
    '" -c "url.file://'+root+'/.insteadOf=https://github.com/" "$@"\n',{mode:0o700});
  writeFileSync(join(root,'gh'),'#!/bin/sh\n[ "$4" = user ] && echo fixture\n',{mode:0o700});
  process.env.PATH=root+':'+path;
  const start=async number=>{
    const job={rule:{},context:{events:[{id:'steer-'+number}]},development:{...i,workDraft:undefined,pullRequestReviews:undefined}};
    const s=await prepareGithub({...isolate(root,job),home:root},job);
    Object.assign(s.input,{workDraft:i.workDraft,pullRequestReviews:i.pullRequestReviews});
    const {task,event,cwd,name}=s;
    const m={task,event,handoff:[],quality:{version:1,items:[]},outcome:'completed',
      evidence:JSON.stringify({implementation:'notApplicable',detail:evidence}),
      files:[{name:'check.txt',sha256:createHash('sha256').update(evidence).digest('hex')}]};
    writeFileSync(join(cwd,'check.txt'),evidence);
    writeFileSync(join(cwd,name),JSON.stringify(m));
    return s;
  };
  const prev=await start('123457');
  i.attempt++;
  const s=await start('123458');
  s.input.scopeReceiptEvent=prev.event;
  const verify=()=>checkScopeSource(s,file=>readFileSync(file));
  const old=join(prev.cwd,'check.txt');
  writeFileSync(old,'changed');
  await assert.rejects(verify(),/复核/);
  writeFileSync(old,evidence);
  const pathToExtra=scope=>join(scope.repos[0].dir,'Extra.ts');
  writeFileSync(pathToExtra(prev),'danger');
  await assert.rejects(verify(),/未列入/);
  rmSync(pathToExtra(prev));
  await verify();
  const p={outcome:'nothing',summary:evidence};
  writeFileSync(pathToExtra(s),'danger');
  await assert.rejects(deliver(s,evidence,async()=>{},undefined,{outcome:'done'}),/未列入/);
  rmSync(pathToExtra(s));
  const rpc={request:async()=>({status:200,payload:{cancel:[]}})},signal=new AbortController().signal;
  const proof=await deliverRun(rpc,1,s,p,signal,signal);
  assert.equal(proof.event,s.event);
  assert.equal(JSON.parse(proof.output).outcome,'completed');
  assert.deepEqual(JSON.parse(proof.output).github,[[before,before]]);
  assert.throws(()=>deliverRun(rpc,1,s,{outcome:'done'},signal,signal),/类型变化/);
  assert.equal(git('-C','test/shop.git','rev-parse',ref),before);
});
