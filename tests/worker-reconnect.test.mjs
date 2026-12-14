import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {requestClient} from '../steer-engine-management/worker-mqtt-transport.mjs';

test('Worker 断线重连后以新的 SUBACK 恢复接单', {timeout:10000}, async t=>{
  let peer, subscriptions=0;
  const broker=createServer(socket=>{
    peer=socket;
    let pending=Buffer.alloc(0);
    socket.on('data',data=>{
      pending=Buffer.concat([pending,data]);
      // 本测试只发送短主题和短 clientId，剩余长度为一个字节。
      while(pending.length>=2 && pending.length>=pending[1]+2){
        const frame=pending.subarray(0,pending[1]+2);
        pending=pending.subarray(frame.length);
        if(frame[0]===0x10) socket.write(Buffer.from([0x20,3,0,0,0]));
        if(frame[0]===0x82){
          subscriptions++;
          socket.write(Buffer.from([0x90,4,frame[2],frame[3],0,1]));
        }
      }
    });
  });
  broker.listen(0,'127.0.0.1');
  await once(broker,'listening');
  const rpc=requestClient({brokerUri:'mqtt://127.0.0.1:'+broker.address().port,clientId:'test'},{down:'test/down'});
  t.after(()=>{rpc.stop();peer?.destroy();broker.close();});
  for(const n of [1,2]){
    for(let i=0;i<180 && (subscriptions<n || !rpc.ready());i++) await delay(20);
    assert.equal(subscriptions,n);
    assert.equal(rpc.ready(),true);
    if(n===1) peer.destroy();
  }
});
