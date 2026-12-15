import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync,realpathSync,writeFileSync,readFileSync,chmodSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {isolate,prepareGithub,saveDraft} from '../steer-engine-management/development-work.mjs';
import {history,confirmHandoff,exhausted,localDraft} from '../steer-engine-management/development-handoff.mjs';
import {digest,bundleStore,unpack,download} from '../steer-engine-management/development-bundle.mjs';

function root(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'task-read-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('切换节点后从早期回执读入正文，拒绝错配来源、漏读和只改复审说明',async t=>{
  const node=root(t),worker=root(t),name='需求规格.md',content='本期需求原文';
  const output=JSON.stringify({summary:'初稿',files:[{name,content,sha256:digest(content)}]});
  writeFileSync(join(node,'proof-11.json'),JSON.stringify({event:'21',worker:'a',output}));
  const item={run:'11',event:'21',step:0,digest:digest(output),worker:'b'};
  const input={task:randomUUID(),step:3,attempt:2,ledger:[item],handoff:{version:'1.0.0',instructions:'核对已确认的全部来源'},
    previous:[],config:{key:51},review:{mode:'revise',items:['嗯去修改吧']},feedback:'嗯去修改吧'};
  assert.throws(()=>history(node,input),/不匹配/);
  item.worker='a';
  history(node,input);
  history(node,input);
  assert.equal(input.previous.length,1);
  const job={development:input,rule:{},context:{events:[{id:'steer-39'}]}};
  const scope=await prepareGithub(isolate(worker,job),job);
  assert.match(job.rule.prompt,/核对已确认的全部来源/);
  assert.equal(input.previous.length,0);
  assert.equal(readFileSync(scope.readSet.files[0].local,'utf8'),content);
  const manifest={evidence:JSON.stringify({answers:[{id:1,status:'已修改'}]})};
  const check=files=>confirmHandoff(scope,manifest,files);
  assert.throws(()=>check([]),/逐项/);
  manifest.handoff=[{event:'21',note:'核对规格中的项目版本与范围清单'}];
  assert.throws(()=>check([]),/实际诉求/);
  manifest.resolution={request:'核对真实版本和全部需求范围',change:'第三节已更新有效项目范围',basis:'对照已确认的原始需求清单',open:[]};
  assert.throws(()=>check([{name:'review-2.md',sha256:digest('样例')}]),/需求正文/);
  assert.throws(()=>check([{name,sha256:digest(content)}]),/需求正文/);
  const revision=[{name,sha256:digest('真实范围')}];
  assert.deepEqual(check(revision),check(revision));
  manifest.resolution.open.push('缺真实版本');
  assert.throws(()=>check(revision),/待落实/);
  const copy=scope.readSet.files[0].local;
  chmodSync(copy,0o600);writeFileSync(copy,'被改动');
  assert.throws(()=>check(revision),/副本/);
});

test('额度耗尽只传受限文本草稿，同一任务显式重试才可读取',async t=>{
  const cwd=root(t),doc=root(t),task=randomUUID();
  assert.ok(exhausted({outcome:'failed',error:"You've hit your usage limit"}));
  assert.ok(exhausted({outcome:'failed',error:'额度已耗尽'}));
  for(const error of ['HTTP 429','network timeout','rate limit'])assert.equal(exhausted({outcome:'failed',error}),false);
  assert.equal(exhausted({outcome:'cancelled',error:'insufficient_quota'}),false);
  const path=join(cwd,'steer-progress.md');
  const scope={cwd,doc,task,event:'1',input:{step:2}};
  writeFileSync(path,'password=placeholder');
  assert.equal(await saveDraft(scope),null);
  writeFileSync(path,'已完成接口，还缺回归');
  const draft=await saveDraft(scope);
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const store=bundleStore(db);
  const job=(id,task,resumeFrom)=>({context:{events:[{id:'steer-'+id}]},
    development:{step:2,task,previous:[],handoff:{resumeFrom}}});
  store.bind('a',job(1,task));
  const proof={event:'1',output:JSON.stringify({bundle:{event:'1',id:draft.id,parts:1}})};
  assert.equal(store.pause('a',proof),false);
  store.transfer('a',{id:draft.id,part:0,data:draft.content});
  assert.ok(store.pause('a',proof));
  const other=job(2,randomUUID(),'1'),fresh=job(3,task),retry=job(4,task,'1');
  for(const [id,j] of [['b',other],['c',fresh],['d',retry]])store.bind(id,j);
  for(const j of [other,fresh])assert.equal(j.development.previous.length,0);
  assert.throws(()=>localDraft(doc,other.development),/归属/);
  const local=job(4,task,'1');localDraft(doc,local.development);
  assert.ok(local.development.previous[0].draft);
  const rpc={request:async packet=>({status:200,payload:store.transfer('d',packet.payload)})};
  await download(rpc,retry);
  assert.deepEqual(retry.development.previous[0].files,unpack(draft));
  const otherRoot=root(t);
  symlinkSync(path,join(otherRoot,'steer-progress.md'));
  assert.equal(await saveDraft({cwd:otherRoot}),null);
});
