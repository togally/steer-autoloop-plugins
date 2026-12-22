import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {enrollWorker,waitForWorker} from '../steer-engine-management/worker-enroll.mjs';
import {startWorkerMqttBridge} from '../steer-engine-management/worker-mqtt-bridge.mjs';
import {getSnapshot} from '../steer-engine-management/worker-runtime.mjs';

// 回环 MQTT 5 只回应本测试的临时登记、心跳与一轮任务，客户端、文件持久化及 HTTP 桥都用正式实现。
const mqtt=createRequire(new URL('../steer-engine-management/package.json',import.meta.url))('mqtt-packet');
test('临时身份登记，正式身份上线，读取配置、领取和回传', {timeout:20000},async t=>{
  const home=mkdtempSync(join(tmpdir(),'Steer MQTT '));
  const engineId='123',workerKey='win-worker',clientId='test-client';
  const token=randomBytes(32).toString('base64url');
  const controller=new AbortController(),peers=new Set(),messages=[];
  const server=createServer(socket=>{
    peers.add(socket);
    socket.on('close',()=>peers.delete(socket));
    const parser=mqtt.parser({protocolVersion:5});
    const send=packet=>socket.write(mqtt.generate(packet,{protocolVersion:5}));
    let down,id;
    parser.on('packet',p=>{
      if (p.cmd==='connect') {
        id=p.clientId;
        return send({cmd:'connack',reasonCode:0,sessionPresent:false});
      }
      if (p.cmd==='subscribe') {
        const topic=p.subscriptions[0].topic;
        if (!topic.includes('discussion') && topic.includes('/down')) down=topic;
        return send({cmd:'suback',messageId:p.messageId,granted:[1]});
      }
      if (p.cmd!=='publish') return;
      send({cmd:'puback',messageId:p.messageId,reasonCode:0});
      const body=JSON.parse(p.payload);
      messages.push({id,body});
      const reply={schemaVersion:1,requestId:body.requestId};
      if(body.type==='DISCOVER') Object.assign(reply,{type:'DISCOVERY',status:'READY',engines:[{engineId}]});
      else if(body.type==='ENROLL') Object.assign(reply,{type:'ENROLLMENT',status:'COMPLETED',
        connection:{workerKey,engineId,clientId,username:'steer-managed-'+clientId}});
      else {
        const payload=body.path==='/v1/steer/worker-runtime'
          ? {workerKey,revision:'1',workingRoot:'~/steer-work',workingRootStatus:'CONFIRMED',confirmationTraceId:randomUUID()}
          : {job:body.path.includes('capacity=1')?{run:5,attempt:1,token}:null};
        Object.assign(reply,{type:'WORKER_RPC_RESULT',status:200,payload});
      }
      send({cmd:'publish',qos:0,topic:down,payload:Buffer.from(JSON.stringify(reply))});
    });
    socket.on('data',bytes=>parser.parse(bytes));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    controller.abort();
    for(const peer of peers) peer.destroy();
    await new Promise(done=>server.close(done));
    rmSync(home,{recursive:true,force:true});
  });
  const code='steer-worker-v1.'+Buffer.from(JSON.stringify({sessionId:'test',clientId:'bootstrap',
    brokerUri:'mqtt://127.0.0.1:'+server.address().port,password:randomBytes(24).toString('hex'),
    expiresAt:new Date(Date.now()+15000).toISOString()})).toString('base64url');
  await enrollWorker({home,code,engine:engineId,name:workerKey});
  const config=JSON.parse(readFileSync(join(home,'config.json'),'utf8'));
  const since=Date.now();
  const url=await startWorkerMqttBridge({home,config,signal:controller.signal,log:()=>{}});
  assert.ok(await waitForWorker(home,config.steerMqtt,5,since));
  assert.equal((await getSnapshot(home)).workingRoot,'~/steer-work');
  const path=url+'/v1/work?capacity=1&claim='+randomUUID()+'&wait=0';
  assert.equal((await fetch(path)).status,401);
  const work=await fetch(path,{headers:{authorization:'Bearer '+config.worker.key}});
  assert.equal((await work.json()).job.run,5);
  const result=await fetch(url+'/v1/runs/5/result',{method:'POST',headers:{authorization:'Bearer '+token},
    body:JSON.stringify({outcome:'done',summary:'ok'})});
  assert.equal(result.status,200);
  assert.deepEqual(messages.slice(0,2).map(m=>m.id),['bootstrap','bootstrap']);
  assert.ok(messages.slice(2).every(m=>m.id===clientId));
  assert.equal(messages.at(-1).body.payload.summary,'ok');
  assert.equal(messages.at(-1).body.token,token);
});
