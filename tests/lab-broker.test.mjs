import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createConnection} from 'node:net';
import {createRequire} from 'node:module';
import {startBroker} from '../steer-engine-management/lab/broker.mjs';

const {connect}=createRequire(new URL('../steer-engine-management/lab/package.json',import.meta.url))('mqtt');
async function fixture(t){
  const b=await startBroker();
  const clients=[];
  t.after(async()=>{
    for(const c of clients) c.end(true);
    await b.close();
  });
  const open=async(settings,extra={})=>{
    const c=connect(b.url,{...settings,protocolVersion:4,clean:true,reconnectPeriod:0,connectTimeout:2000,...extra});
    clients.push(c);
    c.on('error',()=>{});
    await new Promise((resolve,reject)=>{
      c.once('connect',resolve);
      c.once('close',()=>reject(Error('连接被拒绝')));
      c.once('error',reject);
    });
    return c;
  };
  return {...b,open};
}
const opts={timeout:10000};

test('独立环回 Broker 双向实发 QoS1，角色只能订阅自己的接收主题',opts,async t=>{
  const b=await fixture(t);
  assert.match(b.url,/^mqtt:\/\/127\.0\.0\.1:[1-9]\d+$/);
  assert.match(b.base,/^steer-lab\/v1\/[a-zA-Z0-9_-]{20,}$/);
  const web=await b.open(b.web),worker=await b.open(b.worker);
  for(const [sender,receiver,path,text] of [[web,worker,'/down','执行样例'],[worker,web,'/up','收到样例']]){
    const topic=b.base+path;
    assert.equal((await receiver.subscribeAsync(topic,{qos:1}))[0].qos,1);
    const received=once(receiver,'message');
    await sender.publishAsync(topic,text,{qos:1});
    const [actual,body,packet]=await received;
    assert.equal(actual,topic);
    assert.equal(body.toString(),text);
    assert.equal(packet.qos,1);
    assert.equal(packet.retain,false);
    for(const other of [topic,b.base+'/+','#','$SYS/#','steer/v1/other']){
      await assert.rejects(sender.subscribeAsync(other,{qos:1}));
    }
  }
});

test('每次启动的身份独立，拒绝匿名、错配、带遗嘱、持久会话和其他协议',opts,async t=>{
  const a=await fixture(t),b=await fixture(t);
  assert.ok(a.url!==b.url && a.base!==b.base && a.worker.password!==b.worker.password);
  await assert.rejects(a.open({}));
  await assert.rejects(a.open({...a.worker,password:a.web.password}));
  await assert.rejects(a.open(b.worker));
  await assert.rejects(a.open(a.worker,{will:{topic:a.base+'/up',payload:'禁止遗嘱',qos:1,retain:true}}));
  await assert.rejects(a.open(a.web,{clean:false,clientId:'fixture'}));
  await assert.rejects(a.open(a.web,{protocolVersion:5}));
});

test('拒绝越权发布、保留消息和 QoS2，订阅者只收到允许的结果',opts,async t=>{
  const b=await fixture(t);
  for(const [sender,receiver,path,other] of [[b.web,b.worker,'/down','/up'],[b.worker,b.web,'/up','/down']]){
    const c=await b.open(receiver),messages=[];
    const topic=b.base+path;
    await c.subscribeAsync(topic,{qos:1});
    c.on('message',(_,data)=>messages.push(data.toString()));
    for(const [target,options] of [[b.base+other,{}],[topic,{retain:true}],['steer/v1/live',{}],[topic,{qos:2}]]){
      const forbidden=await b.open(sender);
      const closed=once(forbidden,'close');
      forbidden.publish(target,'不应发出',{qos:1,...options});
      await closed;
    }
    const ok=await b.open(sender);
    const receipt=once(c,'message');
    await ok.publishAsync(topic,'唯一结果',{qos:1});
    await receipt;
    assert.deepEqual(messages,['唯一结果']);
  }
});

test('关闭会回收已连接和未认证的 socket，多次关闭均可结束',opts,async t=>{
  const b=await fixture(t);
  const client=await b.open(b.web);
  const socket=createConnection({host:'127.0.0.1',port:Number(new URL(b.url).port)});
  await once(socket,'connect');
  // 部分系统在服务端主动关断时先发 ECONNRESET，仍须等待两条连接真正关闭。
  const closed=c=>new Promise(resolve=>c.once('close',resolve));
  socket.on('error',err=>assert.equal(err.code,'ECONNRESET'));
  await Promise.all([closed(client),closed(socket),b.close(),b.close()]);
  await assert.rejects(b.open(b.worker));
});
