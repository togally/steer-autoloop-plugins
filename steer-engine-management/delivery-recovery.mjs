// 只识别未跟踪的编译器模块。目录、后缀或魔数单独命中都不能豁免业务文件。
import {open,lstat,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

export async function swiftCache(dir,name){
  if(!/^(?:[^/.][^/]*\/)*(?:cache|ModuleCache(?:\.noindex)?)\/(?:modules\.timestamp|[\w.]+-[A-Z0-9]{5,32}\.swiftmodule|[A-Z0-9]{5,32}\/[\w.]+-[A-Z0-9]{5,32}\.pcm)$/.test(name))return false;
  const path=join(dir,name);
  try{
    const st=await lstat(path);
    if(!st.isFile()||st.nlink!==1||await realpath(path)!==path)return false;
    if(name.endsWith('/modules.timestamp'))return st.size===0;
    if(st.size<32)return false;
    const stream=await open(path,'r');
    try{
      const buf=Buffer.alloc(4096);
      await stream.read(buf);
      if(name.endsWith('.swiftmodule'))return buf.readUInt32BE()===0xe29ca80e;
      return buf.readUInt32BE()===0x43504348 ||
        buf.readUInt32BE()===0xcffaedfe&&buf.includes('__clangast');
    }finally{await stream.close();}
  }catch{return false;}
}

// 只重试网络瞬断，每次重读远端。已到目标提交视为上次回包丢失，未知版本交给人工。
export class NetworkFailure extends Error {}
export async function pushWithReadback(r,read,push,signal){
  for(let attempt=0;;attempt++){
    signal?.throwIfAborted();
    try{
      const tip=await read(r);
      if(tip===r.after||tip===r.remote&&r.before===r.after)return attempt;
      if(tip!==r.remote)throw Error('远端有新提交，已停止推送');
      signal?.throwIfAborted();
      await push(r);
      if(await read(r)!==r.after)throw Error('推送后未能核实远端提交');
      return attempt;
    }catch(error){
      if(!(error instanceof NetworkFailure)||attempt>=2)throw error;
      await delay(300*(attempt+1),undefined,{signal});
    }
  }
}
