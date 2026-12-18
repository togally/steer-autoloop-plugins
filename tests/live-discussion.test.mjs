import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {discussionHandler,discussionTopics} from '../steer-engine-management/live-discussion.mjs';

const request=()=>({schemaVersion:1,type:'RD_CHAT',sessionId:randomUUID(),requestId:randomUUID(),
  expiresAt:Date.now()+30000,prompt:'隔离测试'});

test('主题只允许本次正式登记的 Worker',()=>{
  const connection={engineId:'9',workerKey:'mac',clientId:'prod-steer-worker-'+'a'.repeat(32)};
  const path='steer/v1/steer/engines/9/workers/mac/sessions/'+connection.clientId;
  assert.deepEqual(discussionTopics(connection),{up:path+'/up/chat',down:path+'/down/chat'});
  assert.equal(discussionTopics({...connection,clientId:'foo/#'}),undefined);
  assert.throws(()=>discussionTopics({...connection,workerKey:'+'}));
});

test('过期、错类型、重复消息不重复运行，首帧确认，流式累计并关闭线程',async()=>{
  const ctrl=new AbortController(), results=[];
  let calls=0,closed=0;
  const discuss=discussionHandler({home:'/home/example',signal:ctrl.signal,load:async()=>({
    closeLiveCodex(){closed++},
    async streamLiveCodex({prompt,onDelta}){
      calls++;
      assert.equal(prompt,'隔离测试');
      await onDelta('已经');await onDelta('记住');
      return '已经记住';
    },
  })});
  const send=async frame=>{results.push(frame)};
  const input=request();
  for (const patch of [{type:'RUNTIME'},{expiresAt:Date.now()-1},{sessionId:'oops'},{prompt:'字'.repeat(23000)}]) {
    await discuss({...input,...patch},send);
  }
  assert.equal(results.length,0);
  await Promise.all([discuss(input,send),discuss(input,send)]);
  await discuss(input,send);
  assert.equal(calls,1);
  assert.deepEqual(results.map(r=>[r.status,r.text]),[['STREAMING',''],['STREAMING','已经'],['DONE','已经记住']]);
  assert.ok(results.every(r=>r.requestId===input.requestId && r.sessionId===input.sessionId));
  ctrl.abort();
  assert.equal(closed,1);
});

test('错误只返回状态，不回传错误内容或混用上一轮',async()=>{
  const results=[];
  const discuss=discussionHandler({signal:new AbortController().signal,load:async()=>({
    closeLiveCodex(){},async streamLiveCodex(){throw new Error('secret')}
  })});
  await discuss(request(),async frame=>{results.push(frame)});
  assert.equal(results.at(-1).status,'FAILED');
  assert.equal(JSON.stringify(results).includes('secret'),false);
});
