import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {liveResources} from '../steer-engine-management/live-resources.mjs';

test('执行前按绑定刷新、回滚、超时复用和拒绝失效缓存',async t=>{
  const home=mkdtempSync(join(tmpdir(),'live-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  mkdirSync(join(home,'steer-node'));
  const settings={engineId:'1',engineEpoch:'epoch',clientId:'client'};
  const rule={name:'steer-12',prompt:'old'};
  const binding={bindingId:'12',workerKey:'worker',agentKey:'agent',rule};
  const save=id=>writeFileSync(join(home,'steer-node','release-state.json'),
    JSON.stringify({epoch:'epoch',last:{id,bindings:[binding]}}));
  save('100');
  const job=()=>({agent:{id:'agent'},run:1,rule:{...rule}});
  let text='new', mode='ok',changes=0;
  const resolver=liveResources({home,settings,timeout:20,log:()=>{},send:async(type,traceId,request)=>{
    assert.equal(type,'RESOURCE_CHECK');
    assert.equal(request.bindingId,'12');
    if(mode==='timeout')return;
    const digest=createHash('sha256').update(text).digest('hex');
    const payload={version:'v2',digest,status:'unchanged'};
    if(request.known!==digest){Object.assign(payload,{status:'updated',prompt:text});changes++;}
    if(mode==='bad')payload.digest='invalid';
    if(mode==='deny')payload.status='denied';
    const respond=epoch=>resolver.message('steer/v1/steer/engines/1/down/command',Buffer.from(JSON.stringify({
      schemaVersion:1,tenant:'steer',engineId:'1',engineEpoch:epoch,type:'RESOURCE_SNAPSHOT',operationId:traceId,
      traceId,expiresAt:new Date(Date.now()+5000),payload
    })),{retain:false});
    respond(mode==='wrong'?'other':'epoch');
  }});
  async function take(){const copy=job();await resolver.apply('worker',copy);return copy.rule.prompt;}
  mode='wrong';await assert.rejects(take);
  mode='ok';changes=0;
  assert.equal(await take(),'new');
  assert.equal(await take(),'new');
  assert.equal(changes,1);
  mode='timeout';assert.equal(await take(),'new');
  mode='ok';text='old';assert.equal(await take(),'old');
  mode='bad';await assert.rejects(take);
  mode='timeout';await assert.rejects(take);
  mode='ok';await take();
  mode='deny';await assert.rejects(take);
  mode='ok';await take();
  mode='timeout';save('101');await assert.rejects(take);
  await assert.rejects(()=>resolver.apply('other',job()));
});
