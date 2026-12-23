// 一次启动一个内存 Broker。只监听 IPv4 回环，不尝试访问系统中已有的 MQTT 服务。
import {createServer} from 'node:net';
import {once} from 'node:events';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {Aedes} from 'aedes';

const secret=()=>randomBytes(24).toString('base64url');
const account=role=>Object.freeze({username:role+'-'+secret(),password:secret()});

export async function startBroker(){
  const base='steer-lab/v1/'+secret(),up=base+'/up',down=base+'/down';
  const worker=account('worker'),web=account('web');
  const roles=new Map([
    [worker.username,{key:Buffer.from(worker.password),publish:up,subscribe:down}],
    [web.username,{key:Buffer.from(web.password),publish:down,subscribe:up}],
  ]);
  const sessions=new WeakMap();
  const broker=await Aedes.createBroker({
    connectTimeout:5000,maxSubscriptions:2,maximumPacketSize:2*1024*1024,
    preConnect(client,packet,done){
      if(packet.protocolVersion!==4 || packet.clean!==true || packet.will) return done(Error('Lab 只允许 MQTT 3.1.1 临时连接'));
      done(null,true);
    },
    authenticate(client,name,password,done){
      const role=roles.get(name);
      if(!role || !Buffer.isBuffer(password) || password.length!==role.key.length ||
          !timingSafeEqual(role.key,password)) return done(null,false);
      sessions.set(client,role);
      done(null,true);
    },
    authorizePublish(client,packet,done){
      const allow=sessions.get(client)?.publish===packet.topic && !packet.retain && packet.qos<=1;
      done(allow ? null : Error('Lab 不允许该发布'));
    },
    authorizeSubscribe(client,subscription,done){
      const allow=sessions.get(client)?.subscribe===subscription.topic && subscription.qos<=1;
      done(null,allow ? subscription : null);
    },
    authorizeForward(client,packet){
      return sessions.get(client)?.subscribe===packet.topic && !packet.retain ? packet : null;
    },
  });
  const sockets=new Set();
  const server=createServer(socket=>{
    sockets.add(socket);
    socket.once('close',()=>sockets.delete(socket));
    broker.handle(socket);
  });
  server.maxConnections=16;
  let closing;
  function close(){
    if(closing) return closing;
    closing=Promise.all([
      new Promise(resolve=>server.close(()=>resolve())),
      new Promise(resolve=>broker.close(resolve)),
    ]).then(()=>{roles.clear();});
    // 未发 CONNECT 的连接不会登记到 Aedes 的客户端列表，也必须关闭。
    for(const socket of sockets) socket.destroy();
    return closing;
  }
  try{
    server.listen({host:'127.0.0.1',port:0,exclusive:true});
    await once(server,'listening');
  }catch(error){await close();throw error;}
  server.on('error',close);
  broker.on('error',close);
  return {url:'mqtt://127.0.0.1:'+server.address().port,worker,web,base,close};
}
