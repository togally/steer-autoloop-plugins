import {createConnection} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';

type Card = {id:number; version:number; title:string; text:string; options:string[]; state:string; kind:string;
  ref:string|null; choice:number|null; answer:string|null; result:string|null; rule?:string};
type Hub = {
  nextCard(wait:number):Promise<{card:Card|null}>;
  delivered(id:number,version:number,ref:string):Promise<unknown>;
  failed(id:number,version:number,reason:string):Promise<unknown>;
  answer(id:number,input:Record<string,unknown>):Promise<Record<string,unknown>>;
};
type Context = {hub:Hub; options:Record<string,unknown>; signal:AbortSignal; log:(line:string)=>void};

function call(path:string, body:Record<string,unknown>, signal:AbortSignal):Promise<Record<string,any>> {
  return new Promise((resolve,reject)=>{
    const socket=createConnection({path,signal});
    let reply='';
    socket.setTimeout(24000,()=>socket.destroy(new Error('timeout')));
    socket.once('connect',()=>socket.write(JSON.stringify(body)+'\n'));
    socket.setEncoding('utf8');
    socket.on('data',chunk=>{
      reply+=chunk;
      if(reply.length>65536){socket.destroy(new Error('response limit'));return;}
      if(reply.includes('\n')){
        try{resolve(JSON.parse(reply.slice(0,reply.indexOf('\n'))));}catch{reject(new Error('invalid receipt'));}
        socket.destroy();
      }
    });
    socket.once('error',reject);
    socket.once('close',()=>reject(new Error('closed')));
  });
}

/** 同时处理 Hub 交给此通道的卡片，以及所有者经 RocketMQ 返回的回答。 */
export default async function channel({hub,options,signal,log}:Context) {
  const path=options.socket;
  if(typeof path!=='string' || !path.startsWith('/')) throw new Error('需要本机 Unix 套接字路径');
  async function cards(){
    while(!signal.aborted){
      let card:Card|null=null;
      try {
        ({card}=await hub.nextCard(5));
        if(!card) continue;
        const {id,version,title,text,options,state,kind,choice,answer,result,rule}=card;
        const receipt=await call(path as string,{op:'card',card:{id,version,title,text,options,state,kind,choice,answer,result,rule}},signal);
        if(receipt.op!=='stored' || typeof receipt.ref!=='string' || receipt.version!==version) throw new Error('unconfirmed');
        await hub.delivered(id,version,receipt.ref);
      } catch {
        if(signal.aborted) return;
        if(card) await hub.failed(card.id,card.version,'Steer 尚未确认保存卡片').catch(()=>{});
        await delay(800);
      }
    }
  }
  async function answers(){
    while(!signal.aborted){
      try {
        const a=await call(path as string,{op:'next'},signal);
        if(a.op==='idle') continue;
        if(a.op!=='answer') throw new Error('unexpected answer');
        let status='ACCEPTED';
        try{
          const input={by:a.by,ref:a.ref,...(Number.isInteger(a.choice)?{choice:a.choice}:{text:a.text})};
          const result=await hub.answer(a.card,input);
          if(result?.changed !== true) status='UNCONFIRMED';
        }catch(e){
          const code=(e as {status?:number}).status;
          if(code===404 || code===409) status='CONFLICT';
          else throw e;
        }
        await call(path as string,{op:'answered',request:a.request,status},signal);
      } catch {
        if(signal.aborted) return;
        await delay(1000);
      }
    }
  }
  log('Steer MQ 通道已启动');
  await Promise.all([cards(),answers()]);
}
