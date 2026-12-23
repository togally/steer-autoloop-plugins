import {randomUUID} from 'node:crypto';
import {hostname,homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {projectHooks} from './project.mjs';
import {existsSync,lstatSync} from 'node:fs';
import {connectAsync} from 'mqtt';
import {trustedPath} from '../private-path.mjs';
import {startBroker} from './broker.mjs';
import {startWeb} from './web.mjs';
import {loadCatalog} from './nacos.mjs';
import {runTurn} from './codex.mjs';
import {dir,time} from './files.mjs';
import {LabWorker,reason} from './worker.mjs';
import {verify} from './verify.mjs';

export async function startLab({env=process.env,home=env.STEER_LAB_HOME||join(homedir(),'.steer-lab'),port=0,invoke,readCatalog}={}){
  home=dir(resolve(home));
  if(!trustedPath(home,lstatSync(home)))throw Error('验证目录必须是当前用户的私有目录');
  env={...env,STEER_LAB_HOME:home};
  const pending=new Map(),log=[],clients=[];
  const broker=await startBroker();
  const up=broker.base+'/up',down=broker.base+'/down';
  let web,worker,sender,receiver,heartbeat,update,closed=false,last=0,queue=Promise.resolve();
  let state={tasks:[],worker:{name:hostname()},catalog:{roles:[]}};
  const connected=()=>Boolean(sender?.connected&&Date.now()-last<15000);
  const getState=()=>({...state,projectEnabled:existsSync(join(home,'project.json')),connected:connected(),worker:{...state.worker,online:connected()},log});
  function record(text){
    log.unshift({text,at:time()});log.length=Math.min(log.length,30);
    web?.update();
  }
  async function connect(credentials,topic,accept){
    const client=await connectAsync(broker.url,{...credentials,protocolVersion:4,clean:true,resubscribe:false,connectTimeout:4000});
    clients.push(client);
    client.on('error',()=>record('本机 MQTT 连接异常'));
    client.on('message',(name,data)=>{
      if(name!==topic||closed)return;
      try{accept(JSON.parse(data.toString()));}catch{record('收到无效消息');}
    });
    async function subscribe(){
      const granted=await client.subscribeAsync(topic,{qos:1});
      if(granted[0]?.qos!==1)throw Error('本机 MQTT 订阅失败');
    }
    client.on('connect',()=>subscribe().catch(()=>record('重新订阅未成功')));
    client.on('offline',()=>{last=0;web?.update();});
    await subscribe();
    return client;
  }
  function publish(client,topic,data){
    if(!client?.connected||closed)throw Error('本机 MQTT 未连接');
    const payload=JSON.stringify(data);
    if(Buffer.byteLength(payload)>1800000)throw Error('回执过大');
    client.publish(topic,payload,{qos:1,retain:false},err=>{if(err&&!closed)record('本机 MQTT 发送失败');});
  }
  function push(){
    if(!receiver?.connected||closed)return;
    clearTimeout(update);update=null;
    const bytes=Buffer.from(JSON.stringify(worker.snapshot()));
    const batch=randomUUID(),size=500000;
    for(let i=0;i<bytes.length;i+=size)
      publish(receiver,up,{batch,i,final:i+size>=bytes.length,part:bytes.subarray(i,i+size).toString('base64')});
  }
  // 页面仅使用同批次的完整快照。
  let chunks=[],batch,offset=0;
  const ready=Promise.withResolvers();
  function receive(m){
    if(m.batch){
      if(m.i===0){chunks=[];batch=m.batch;offset=0;}
      if(m.batch!==batch||offset!==m.i)return;
      const chunk=Buffer.from(m.part,'base64');
      chunks.push(chunk);offset+=chunk.length;
      if(m.final){
        state=JSON.parse(Buffer.concat(chunks).toString());chunks=[];last=Date.now();
        web?.update();ready.resolve();
      }
      return;
    }
    const request=pending.get(m.id);
    if(!request)return;
    pending.delete(m.id);
    clearTimeout(request.timer);
    if(m.error)request.reject(Error(m.error));
    else request.resolve(m.result);
    record(request.action+(m.error?' 未完成':' 已回执'));
  }
  function command(body){
    if(!connected()||pending.size>32)throw Error('本机 Worker 暂时不可用');
    const id=randomUUID(),request=Promise.withResolvers();
    const timer=setTimeout(()=>{pending.delete(id);request.reject(Error('等待 Worker 回执超时，请刷新状态'));},60000);
    pending.set(id,{...request,timer,action:body.action});
    try{publish(sender,down,{...body,id,expires:Date.now()+60000});}
    catch(e){clearTimeout(timer);pending.delete(id);request.reject(e);}
    return request.promise;
  }
  async function close(){
    if(closed)return;
    closed=true;
    clearInterval(heartbeat);clearTimeout(update);
    for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error('验证页正在关闭'));}
    await queue;
    try{await worker?.close();}
    finally{
      await web?.close();
      await Promise.allSettled(clients.map(c=>c.endAsync(true)));
      await broker.close();
    }
  }
  try{
    worker=new LabWorker({home,...projectHooks(home,{distribution:env.STEER_LAB_IOS_DISTRIBUTION==='testflight'}),mode:invoke?'fixture':'codex',invoke:invoke??(options=>runTurn({...options,env})),
      readCatalog:readCatalog??(()=>loadCatalog({cacheDir:join(home,'nacos'),env})),
      notify:()=>{if(!update&&!closed)update=setTimeout(push,100);}});
    await worker.init();
    sender=await connect(broker.web,up,receive);
    receiver=await connect(broker.worker,down,m=>{
      queue=queue.then(async()=>{
        if(closed)return;
        let reply;
        try{reply={id:m.id,result:await worker.handle(m)};}
        catch(e){reply={id:m.id,error:reason(e)};}
        push();
        publish(receiver,up,reply);
      }).catch(()=>record('回执发送中断'));
    });
    push();
    heartbeat=setInterval(()=>{push();if(!connected())web?.update();},5000);
    const timer=setTimeout(()=>ready.reject(Error('未收到首次 MQTT 心跳')),8000);
    try{await ready.promise;}finally{clearTimeout(timer);}
    web=await startWeb({port,getState,command,file:async(taskId,name)=>(await command({action:'file',taskId,name})).content});
    return {url:web.url,close};
  }catch(e){await close();throw e;}
}

if(import.meta.main){
  let app;
  try{
    app=await startLab({port:Number(process.env.STEER_LAB_PORT||4317)});
    console.log('Worker Lab  '+app.url);
    for(const key of ['SIGINT','SIGTERM'])process.once(key,()=>app.close());
    if(process.argv.includes('--verify')){
      try{console.log(JSON.stringify(await verify(app.url),null,2));}
      finally{await app.close();}
    }
  }catch(e){console.error(reason(e),e.code||'');process.exitCode=1;}
}
