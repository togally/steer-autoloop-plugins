// 只允许持有原生运行凭证的 Worker 读写该轮被授予的文件。业务消息只携带摘要。
import {createHash} from 'node:crypto';
import {deflateRawSync,inflateRawSync} from 'node:zlib';
import {runtimeEnvelope} from './worker-mqtt-transport.mjs';

export const digest=value=>createHash('sha256').update(value).digest('hex');
const block=128*1024, max=128, limit=12*1024*1024;
const valid=key=>typeof key==='string'&&/^[a-f0-9]{64}$/.test(key);
export function pack(files){
  const data=Buffer.from(JSON.stringify(files));
  if(data.length>limit)throw Error('研发包过大');
  const content=deflateRawSync(data).toString('base64');
  return {id:digest(content),parts:Math.ceil(content.length/block),content};
}
export function unpack(bundle){
  if(!valid(bundle.id)||bundle.content.length>max*block||digest(bundle.content)!==bundle.id)throw Error('交接摘要失效');
  return JSON.parse(inflateRawSync(Buffer.from(bundle.content,'base64'),{maxOutputLength:limit}));
}

const reference=prior=>{
  try{return JSON.parse(prior.output).bundle}catch{return null}
};
export function grants(input){
  return (input.previous||[]).map(reference).filter(b=>b&&valid(b.id));
}

// 摘要清单只取自平台冻结的任务，不能从请求参数增加读取权限。
export function bundleStore(db){
  db.exec(`CREATE TABLE IF NOT EXISTS rd_transfer (
    identity TEXT PRIMARY KEY,task TEXT NOT NULL,event TEXT NOT NULL,allowed TEXT NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS rd_drafts (
    task TEXT NOT NULL,event TEXT NOT NULL,ref TEXT NOT NULL,PRIMARY KEY(task,event));
    CREATE TABLE IF NOT EXISTS rd_blocks (
    task TEXT NOT NULL,event TEXT NOT NULL,hash TEXT NOT NULL,part INTEGER NOT NULL,data TEXT NOT NULL,
    PRIMARY KEY(task,event,part));`);
  const lookup=db.prepare('SELECT * FROM rd_transfer WHERE identity=? AND expires>?');
  const chunk=db.prepare('SELECT data FROM rd_blocks WHERE task=? AND event=? AND hash=? AND part=?');
  const save=db.prepare('INSERT OR IGNORE INTO rd_blocks VALUES(?,?,?,?,?)');
  return {
    pause(identity,proof){
      const info=lookup.get(identity,Date.now());
      if(!info||!this.verify(identity,proof))return false;
      const ref=JSON.parse(proof.output).bundle;
      if(!ref)return false;
      db.prepare('INSERT OR IGNORE INTO rd_drafts VALUES(?,?,?)').run(info.task,info.event,JSON.stringify(ref));
      return true;
    },
    bind(identity,job){
      const input=job.development;
      const prior=input.handoff?.resumeFrom;
      if(prior){
        const row=db.prepare('SELECT ref FROM rd_drafts WHERE task=? AND event=?').get(input.task,prior);
        if(row)input.previous.push({draft:true,archive:true,event:prior,step:input.step,
          output:JSON.stringify({summary:'未验收草稿，先核对基线和剩余事项，不能直接提交',files:[],bundle:JSON.parse(row.ref)})});
      }
      const event=job.context.events[0].id.slice(6);
      db.prepare('DELETE FROM rd_transfer WHERE expires<=?').run(Date.now());
      db.prepare('INSERT OR IGNORE INTO rd_transfer VALUES(?,?,?,?,?)')
        .run(identity,job.development.task,event,JSON.stringify(grants(job.development)),Date.now()+7*86400000);
    },
    transfer(identity,{id,part,data,event}){
      const info=lookup.get(identity,Date.now());
      if(!info||!valid(id)||!Number.isSafeInteger(part)||part<0||part>=max)return;
      if(data!==undefined){
        if(typeof data!=='string'||!data.length||data.length>block||!/^[A-Za-z0-9+/]+=*$/.test(data))return;
        save.run(info.task,info.event,id,part,data);
        if(chunk.get(info.task,info.event,id,part)?.data===data)return {saved:true};
      }else if(JSON.parse(info.allowed).some(b=>b.id===id&&b.event===event&&part<b.parts)){
        return chunk.get(info.task,event,id,part);
      }
    },
    verify(identity,proof){
      const info=lookup.get(identity,Date.now());
      if(!info||proof.event!==info.event)return false;
      const b=JSON.parse(proof.output).bundle;
      if(!b)return true;
      if(!valid(b.id)||b.event!==info.event||!Number.isSafeInteger(b.parts)||b.parts<1||b.parts>max)return false;
      const hash=createHash('sha256');
      for(let i=0;i<b.parts;i++){
        const row=chunk.get(info.task,info.event,b.id,i);
        if(!row)return false;
        hash.update(row.data);
      }
      return hash.digest('hex')===b.id;
    }
  };
}

async function exchange(rpc,job,signal,payload){
  const {packet,timeout}=runtimeEnvelope('POST','/v1/runs/'+job.run+'/bundle',{token:job.token,payload});
  const r=await rpc.request(packet,{timeout,signal});
  if(r?.status!==200)throw Error('文件交接未确认');
  return r.payload;
}
export async function upload(rpc,job,signal,bundle){
  for(let part=0;part<bundle.parts;part++){
    const response=await exchange(rpc,job,signal,{id:bundle.id,part,data:bundle.content.slice(part*block,(part+1)*block)});
    if(!response?.saved)throw Error('分片未保存');
  }
}
export async function download(rpc,job,signal){
  for(const prior of job.development.previous||[]){
    const bundle=reference(prior);
    if(!bundle)continue;
    if(!valid(bundle.id)||!Number.isSafeInteger(bundle.parts)||bundle.parts<1||bundle.parts>max)throw Error('交接清单错误');
    let content='';
    for(let part=0;part<bundle.parts;part++){
      const res=await exchange(rpc,job,signal,{id:bundle.id,event:bundle.event,part});
      content+=res.data;
    }
    prior.files=unpack({...bundle,content});
  }
}
