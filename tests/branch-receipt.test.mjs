import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sendBranchReceipt} from '../steer-engine-management/worker-mqtt-transport.mjs';

test('提审回执只在发送完成后记录事件和状态，不输出执行内容',async()=>{
  const lines=[],log=line=>lines.push(line);
  const result={op:'INSPECT',event:'10',results:[{state:'OPEN',number:1},{state:'private/text'}]};
  const client={connected:true,publishAsync:async(topic,data,options)=>{
    assert.equal(topic,'up');
    assert.deepEqual(JSON.parse(data),result);
    assert.equal(options.qos,1);
    assert.equal(lines.length,0);
  }};
  await sendBranchReceipt(client,'up',result,log);
  assert.deepEqual(lines,['研发提审回执已发送 event=10 OPEN,UNKNOWN']);
  await assert.rejects(sendBranchReceipt({connected:false},'up',result,log));
  await sendBranchReceipt({...client,publishAsync:async()=>{}},'up',{...result,op:'CHECK'},log);
  assert.equal(lines.length,1);
});
