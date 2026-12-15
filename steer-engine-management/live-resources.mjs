import {createHash,randomUUID} from 'node:crypto';
import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';

const hash = text => createHash('sha256').update(text).digest('hex');

// 每次领取时只校验已加载规则。缓存按发布、身份和原文隔离，绝不写回规则文件。
export function liveResources({home,settings,send,log,timeout=2500}) {
  const {engineId,engineEpoch,clientId}=settings;
  const journal=join(home,'steer-node','release-state.json');
  const pending=new Map(), cache=new Map();

  function message(topic,bytes,packet) {
    if(topic!=='steer/v1/steer/engines/'+engineId+'/down/command'||bytes.length>400000)return false;
    let reply;
    try { reply=JSON.parse(bytes); } catch { return false; }
    if(reply?.type!=='RESOURCE_SNAPSHOT')return false;
    if(!packet.retain && reply.schemaVersion===1 && reply.tenant==='steer' &&
        reply.engineId===engineId && reply.engineEpoch===engineEpoch &&
        reply.operationId===reply.traceId && Date.parse(reply.expiresAt)>Date.now()){
      pending.get(reply.traceId)?.(reply.payload ?? {});
    }
    return true;
  }

  async function apply(workerKey,job) {
    const name=job.rule?.name;
    if(!/^steer-[1-9]\d{0,18}$/.test(name)||!existsSync(journal))return;
    const {epoch,last}=JSON.parse(readFileSync(journal,'utf8'));
    const binding=last?.bindings?.find(b=>b.rule.name===name);
    if(!binding)return;
    const agentKey=job.agent.id, original=job.rule.prompt??'';
    if(epoch!==engineEpoch||binding.agentKey!==agentKey||binding.workerKey!==workerKey||
       (binding.rule.prompt??'')!==original)throw Error('任务与加载记录不一致');
    const identity={clientId,workerKey,agentKey,releaseId:last.id,bindingId:binding.bindingId};
    const key=hash(JSON.stringify([identity,original]));
    const prior=cache.get(key);
    const trace=randomUUID();
    const result=await new Promise(resolve=>{
      const timer=setTimeout(()=>finish(null),timeout);
      function finish(data){clearTimeout(timer);pending.delete(trace);resolve(data);}
      pending.set(trace,finish);
      Promise.resolve().then(()=>send('RESOURCE_CHECK',trace,{...identity,known:prior?.digest??hash(original)},trace))
        .catch(()=>finish(null));
    });
    let entry=prior;
    if(result===null){
      if(!prior)throw Error('资源校验超时且无已验证缓存');
      log('资源校验超时，沿用已验证版本 run='+job.run);
    }else{
      const {status,version,digest}=result;
      const prompt=status==='unchanged'?(prior?.prompt??original):result.prompt;
      if(!['updated','unchanged'].includes(status)||typeof prompt!=='string'||prompt.length>8000||
          typeof version!=='string'||!/^[\w.-]{1,128}$/.test(version)||digest!==hash(prompt)){
        cache.delete(key);
        throw Error('资源校验未通过');
      }
      entry={version,digest,prompt};
      if(cache.size>=256)cache.delete(cache.keys().next().value);
      cache.set(key,entry);
    }
    if(entry.prompt!==original)job.rule.prompt=entry.prompt;
    log('执行资源 run='+job.run+' catalog='+entry.version+' digest='+entry.digest);
  }
  return {apply,message};
}
