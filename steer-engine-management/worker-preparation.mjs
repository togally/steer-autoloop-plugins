import {randomUUID} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,readdirSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

// 只有本机原生 Worker 持续发起 work。升级方先建锁，再查本进程的准备标志和未完结的 entry。
// 发出领取前先登记、再查锁，覆盖长轮询返回至 entry 落盘前的空隙。磁盘上不存 claim、令牌或任务内容。
export function preparationGate(home){
  const dir=join(home,'steer-node','worker-preparing'),lock=join(home,'steer-node','upgrade.lock');
  mkdirSync(dir,{recursive:true,mode:0o700});
  if(!lstatSync(dir).isDirectory())throw Error('Worker 准备目录无效');
  // 只清理系统确认已经退出的进程。时间长、无权限或身份不明都不能证明任务已停止。
  for(const file of readdirSync(dir)){
    const owner=/^([1-9]\d{0,9})-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json(?:\.tmp)?$/.exec(file);
    if(!owner)continue;
    try{process.kill(Number(owner[1]),0);}
    catch(error){if(error.code==='ESRCH')rmSync(join(dir,file),{force:true});}
  }
  const pending=new Map();
  let closed=false;
  function register(claim){
    const file=join(dir,process.pid+'-'+randomUUID()+'.json'),start=Date.now();
    function record(run){
      const tmp=file+'.tmp';
      writeFileSync(tmp,JSON.stringify({pid:process.pid,start,run}),{flag:'wx',mode:0o600});
      renameSync(tmp,file);
    }
    record(null);
    const slot={busy:false,
      release(){
        rmSync(file,{force:true});
        pending.delete(claim);
      },
      end(){slot.busy=false;if(closed)slot.release();},
      claimed({run,attempt,token}){
        if(!Number.isSafeInteger(run)||run<1||!Number.isSafeInteger(attempt)||attempt<1)
          throw Error('Worker 领取编号无效');
        record(run);
        slot.entry=join(home,'worker','runs',run+'-'+attempt,'entry.json');
        slot.matches=(id,key)=>run===id&&token===key;
      },
    };
    pending.set(claim,slot);
    return slot;
  }
  return {
    // 整单没有旧协议的 entry.json，持有升级互斥标志直至所有岗位退出。
    primary(){
      if(closed)throw Error('节点正在停止');
      const slot=register(Symbol());
      if(existsSync(lock)){
        slot.release();
        throw Error('节点正在升级，请稍后继续');
      }
      slot.busy=true;
      return slot.release;
    },
    begin(packet){
      if(closed)throw Error('Worker 已停止领取');
      for(const slot of pending.values()){
        if(!slot.busy&&slot.entry&&existsSync(slot.entry))slot.release();
      }
      const query=new URLSearchParams(packet.path.split('?')[1]);
      if(query.get('capacity')==='0')return null;
      const claim=query.get('claim');
      if(!claim||claim.length>200)throw Error('Worker 领取请求无效');
      const prior=pending.get(claim);
      if(prior?.busy)throw Error('Worker 正在准备同一轮任务');
      const slot=prior||register(claim);
      if(existsSync(lock)){
        if(!prior)slot.release();
        query.set('capacity','0');
        query.set('wait','1');
        packet.path='/v1/work?'+query;
        return null;
      }
      // 原生 Worker 断线后沿用同一 claim。保留占用标志，重新领取和核验，不缓存旧任务或旧工作区。
      slot.busy=true;
      return slot;
    },
    settled(run,token){
      for(const slot of pending.values()){
        if(!slot.busy&&slot.matches?.(run,token))slot.release();
      }
    },
    close(){
      closed=true;
      for(const slot of pending.values())if(!slot.busy)slot.release();
    },
  };
}
