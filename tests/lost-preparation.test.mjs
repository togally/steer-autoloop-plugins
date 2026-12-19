import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readProgress} from '../steer-engine-management/development-run.mjs';
import {developmentSource} from '../steer-engine-management/builtin-source.mjs';
import {BranchConflictError,DeliveryError} from '../steer-engine-management/development-github.mjs';
import {preparationFailure} from '../steer-engine-management/worker-mqtt-bridge.mjs';

test('仅支持交接的版本冲突立即交回核对，网络故障仍重试且未知错误不泄露',()=>{
  const conflict=new BranchConflictError('team/docs');
  const input={handoff:{version:'1'}};
  assert.deepEqual(preparationFailure({},conflict),{outcome:'failed',error:conflict.message});
  const fetch=new DeliveryError('team/docs · GitHub fetch 失败');
  assert.deepEqual(preparationFailure(input,fetch),{outcome:'failed',error:fetch.message});
  assert.doesNotMatch(preparationFailure(input,new Error('secret')).error,/secret/);
});
test('已领取未见启动的开发失联只交回待核对，保留原生状态和晚到回执',t=>{
  const home=mkdtempSync(join(tmpdir(),'lost-development-'));
  const db=new DatabaseSync(join(home,'hub.db'));
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true})});
  db.exec('create table projections(collection text,key text,data text,primary key(collection,key));create table run_events(event_id integer,run_id integer);insert into run_events values(1,2)');
  const put=(c,k,v)=>db.prepare('insert or replace into projections values(?,?,?)').run(c,String(k),JSON.stringify(v));
  const run={state:'unknown',id:2,claimed_at:'now',agent:'a',rule:'r',rules_version:4,attempts:0,
    session:null,link:null,last_result:null};
  const config={type:'rd.role.backend',stepType:'rd.develop',key:8};
  const p={nativeEvent:'1',subject:'s',type:config.type,development:{target:'a / w',config,githubDelivery:true,
    authorizedAction:false,codeDelivery:1,branchPolicy:{skill:'@role/steer-branch-management'},handoff:{version:'1'}}};
  put('events',1,{id:1,source:developmentSource,detail:'steer-rd/1',subject:p.subject,type:p.type,key:'steer-3'});
  put('runs',2,run);
  put('config',4,{value:{rules:[{name:'r',to:'a'}],agents:{a:{worker:'w'}}}});
  const read=(patch={})=>readProgress(home,'3',{...p,development:{...p.development,...patch}});
  for(const key of [8,9,24])assert.equal(read({config:{...config,key}}).status,'FAILED');
  assert.match(read().output,/核对原进程已停止/);
  assert.deepEqual(JSON.parse(db.prepare("select data from projections where collection='runs'").get().data),run);
  assert.equal(read({target:'a / other'}),undefined);
  assert.equal(readProgress(home,'3',{...p,stop:true}).status,'RUNNING');
  for(const patch of [{authorizedAction:true},{authorizedAction:undefined},{authorization:'已授权'},{deliveryOnly:true},
    {analysis:true},{migration:{}},{repair:{}},{kickoff:true},{alignment:{}},{githubDelivery:false},{codeDelivery:0},
    {handoff:null},{branchPolicy:{skill:'other'}},{config:{...config,stepType:'rd.review'}},{config:{...config,key:46}}])
    assert.equal(read(patch).status,'RUNNING');
  for(const patch of [{state:'claimed'},{session:'active'},{link:'active'},{attempts:1},{last_result:'prior'},{cancel_at:'now'}]){
    put('runs',2,{...run,...patch});
    assert.equal(read().status,'RUNNING');
  }
  put('runs',2,run);
  mkdirSync(join(home,'steer-node','development'),{recursive:true});
  writeFileSync(join(home,'steer-node','development','proof-2.json'),'{}');
  assert.equal(read().status,'RUNNING');
  put('runs',2,{...run,state:'done',finished_at:'now',summary:'已交回',last_result:'ok'});
  assert.equal(read().status,'DONE');
});
test('只读采集和需求修改租约失联须核对，其他步骤和错误身份不可自动转失败',t=>{
  const home=mkdtempSync(join(tmpdir(),'lost-preparation-'));
  const db=new DatabaseSync(join(home,'hub.db'));
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true})});
  db.exec('create table projections(collection text,key text,data text);create table run_events(event_id integer,run_id integer);insert into run_events values(1,2)');
  const add=(c,k,v)=>db.prepare('insert into projections values(?,?,?)').run(c,String(k),JSON.stringify(v));
  add('events',1,{id:1,source:developmentSource,detail:'steer-rd/1',subject:'s',type:'rd.plan',key:'steer-3'});
  add('runs',2,{state:'unknown',id:2,claimed_at:'now',agent:'a',rule:'r',rules_version:4});
  add('config',4,{value:{rules:[{name:'r',to:'a'}],agents:{a:{worker:'w'}}}});
  const read=(key,target='a / w')=>readProgress(home,'3',{nativeEvent:'1',subject:'s',type:'rd.plan',development:{target,config:{key}}});
  assert.equal(read(32).status,'FAILED');
  assert.equal(read(51).status,'FAILED');
  assert.equal(read(51,'a / other'),undefined);
  assert.equal(read(42).status,'RUNNING');
  assert.equal(read(32,'a / other'),undefined);
  const update=state=>db.prepare("UPDATE projections SET data=json_set(data,'$.state',?) WHERE collection='runs'").run(state);
  for(const state of ['claimed','queued']){
    update(state);
    assert.equal(read(51).status,'RUNNING');
  }
  update('unknown');
  mkdirSync(join(home,'steer-node','development'),{recursive:true});
  writeFileSync(join(home,'steer-node','development','proof-2.json'),'{}');
  assert.equal(read(51).status,'RUNNING');
  db.prepare("UPDATE projections SET data=json_set(data,'$.state','cancelled','$.summary','模型额度耗尽，已保存','$.finished_at','now') WHERE collection='runs'").run();
  const p={nativeEvent:'1',subject:'s',type:'rd.plan',development:{target:'a / w',handoff:{version:'1'}}};
  assert.equal(read(51).status,'STOPPED');
  assert.equal(readProgress(home,'3',p).status,'FAILED');
  assert.equal(readProgress(home,'3',{...p,stop:true}).status,'STOPPED');
  const failure=preparationFailure(p.development,new BranchConflictError('team/docs'));
  assert.equal(failure.outcome,'cancelled');
  db.prepare("UPDATE projections SET data=json_set(data,'$.state',?,'$.summary',?) WHERE collection='runs'").run(failure.outcome,failure.summary);
  const progress=readProgress(home,'3',p);
  assert.equal(progress.status,'FAILED');
  assert.match(progress.output,/交付待核对，team\/docs · 任务分支与派单版本不一致/);
  assert.equal(readProgress(home,'3',{...p,stop:true}).status,'STOPPED');
});
