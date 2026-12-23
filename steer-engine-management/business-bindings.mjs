import {readFile,writeFile,rename,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,timingSafeEqual} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {hasMailObjects} from './mail-preparation.mjs';
import {developmentSource, developmentSecret, prepareDevelopment} from './builtin-source.mjs';

import {readProgress} from './development-run.mjs';

const pluginKey=/^(?:steer-mail|steer-ext-[1-9][0-9]{0,18})$/;
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

async function sourceSecret(home, key) {
  if (key === developmentSource) return developmentSecret(home) ?? externalSourceSecret(key);
  return externalSourceSecret(key);
}

async function externalSourceSecret(key) {
  const mapping=process.env.STEER_EXTERNAL_SOURCE_KEYS_FILE;
  if(!mapping)return;
  try {
    const refs=JSON.parse(await readFile(mapping,'utf8'));
    if(!Object.hasOwn(refs,key)||typeof refs[key]!=='string')return;
    return (await readFile(refs[key],'utf8')).trim();
  } catch {
    return undefined;
  }
}

function authorized(db,kind,key,secret) {
  if(!secret)return false;
  const row=db.prepare("SELECT json_extract(data,'$.hash') AS hash FROM projections WHERE collection='keys' AND key=?")
    .get(kind+':'+key);
  if(!row || !/^[a-f0-9]{64}$/i.test(row.hash))return false;
  const expected=Buffer.from(row.hash,'hex');
  return timingSafeEqual(expected,createHash('sha256').update(secret).digest());
}

export function mailBindingFailure(home,mail) {
  if(!mail?.ready)return 'MAIL_HANDLER_UNAVAILABLE';
  const db=new DatabaseSync(join(home,'hub.db'),{readOnly:true});
  try {
    // 绑定和安装回执都以实际加载的原生配置及授权为准。
    const row = db.prepare("SELECT data FROM projections WHERE collection='config' AND key='rules'").get();
    if (!hasMailObjects(row && JSON.parse(row.data).value)) return 'MAIL_HANDLER_UNAVAILABLE';
    if (!authorized(db,'source','steer-mail',mail.sourceKey)) return 'MAIL_SOURCE_NOT_AUTHORIZED';
    if (!authorized(db,'channel','steer-mail',mail.channelKey)) return 'MAIL_CHANNEL_NOT_AUTHORIZED';
  } finally {
    db.close();
  }
}

async function bindingFailure(home,key,mail,prepare) {
  // 仅在身份、代次和绑定意图通过检查后调用准备逻辑。解绑和事件投递不产生授权。
  if (key === 'steer-mail' && prepare?.mail) mail = await prepare.mail();
  if (key === developmentSource && prepare?.runtime) {
    try {
      const runtime = await prepare.runtime();
      const legacy = await externalSourceSecret(key);
      prepareDevelopment(home, runtime, legacy);
    } catch {
      return 'EXTERNAL_SOURCE_UNAVAILABLE';
    }
  }
  if (key === 'steer-mail') return mailBindingFailure(home,mail);
  const secret = await sourceSecret(home,key);
  if (!secret) return 'EXTERNAL_SOURCE_UNAVAILABLE';
  const db = new DatabaseSync(join(home,'hub.db'),{readOnly:true});
  try {
    if (!authorized(db,'source',key,secret)) return 'EXTERNAL_SOURCE_UNAVAILABLE';
  } finally {
    db.close();
  }
}

// 节点按引擎代次保存配置。重发可再次确认，迟到的旧申请不能覆盖新设置。
export async function applyBusinessBinding(home,settings,m,send,mail,prepare) {
  const p=m?.payload;
  const start=Date.parse(m.createdAt),end=Date.parse(m.expiresAt),now=Date.now();
  if(m.tenant!=='steer'||m.schemaVersion!==1||m.engineId!==settings.engineId||m.engineEpoch!==settings.engineEpoch||
      !uuid.test(m.operationId)||m.traceId!==m.operationId||typeof p?.pluginKey!=='string'||!pluginKey.test(p.pluginKey)||
      typeof p.generation!=='string'||!/^[1-9][0-9]{0,18}$/.test(p.generation)||typeof p.bound!=='boolean'||
      !Number.isFinite(start)||!Number.isFinite(end)||start>now+30000||end<=now||end<=start||end-start>301000)return;
  const dir=join(home,'steer-node');await mkdir(dir,{recursive:true,mode:0o700});
  const file=join(dir,'business-bindings.json');
  let state={};
  try{state=JSON.parse(await readFile(file,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
  if(state.engineEpoch!==settings.engineEpoch)state={engineEpoch:settings.engineEpoch,bindings:{}};
  const old=state.bindings[p.pluginKey];
  if(old && (BigInt(old.generation)>BigInt(p.generation)||
     old.generation===p.generation && ((old.requestedBound ?? old.bound)!==p.bound||old.operationId!==m.operationId)))return;
  let outcome=old;
  if(old?.generation!==p.generation) {
    const reason=p.bound ? await bindingFailure(home,p.pluginKey,mail,prepare) : undefined;
    outcome={generation:p.generation,bound:reason ? old?.bound===true : p.bound,operationId:m.operationId};
    if(reason)Object.assign(outcome,{reason,requestedBound:p.bound});
    state.bindings[p.pluginKey]=outcome;
    await writeFile(file+'.tmp',JSON.stringify(state),{mode:0o600});
    await rename(file+'.tmp',file);
  }
  const receipt={pluginKey:p.pluginKey,generation:p.generation,bound:p.bound,clientId:settings.clientId};
  if(outcome.reason) {
    await send('PLUGIN_BINDING_REJECTED',m.operationId,{...receipt,reason:outcome.reason,previouslyBound:outcome.bound},m.traceId);
  } else {
    await send('PLUGIN_BOUND',m.operationId,receipt,m.traceId);
  }
}

// 每个外部来源独立授权；按平台事件号调原生幂等入口，再回传真实事件编号。
export async function submitBusinessEvent(home,settings,m,send,signal) {
  const p=m?.payload, id=m.operationId, start=Date.parse(m.createdAt),end=Date.parse(m.expiresAt),now=Date.now();
  if(m.tenant!=='steer'||m.schemaVersion!==1||m.engineId!==settings.engineId||m.engineEpoch!==settings.engineEpoch||
    !/^[1-9][0-9]{0,18}$/.test(id)||id!==m.traceId||!/^steer-ext-[1-9][0-9]{0,18}$/.test(p?.pluginKey)||
    !Number.isFinite(start)||!Number.isFinite(end)||start>now+30000||end<=now||end<=start||end-start>301000)return;
  // 旧 MQTT 队列可能在升级后重投。只接受已存在运行的核验或停止，绝不新建逐岗事件。
  const historical=p.pluginKey===developmentSource&&!!p.development&&!!p.nativeEvent;
  if(!historical&&(m.type==='DEVELOPMENT_EVENT'||p.pluginKey===developmentSource||p.development))return;
  const state=JSON.parse(await readFile(join(home,'steer-node','business-bindings.json'),'utf8'));
  if(state.engineEpoch!==m.engineEpoch||state.bindings[p.pluginKey]?.bound!==true)return;
  const secret=await sourceSecret(home,p.pluginKey);
  if(!secret)throw Error('目标外部来源缺少专用授权');
  const origin=new URL(JSON.parse(await readFile(join(home,'config.json'),'utf8')).url);
  if(!['127.0.0.1','localhost','[::1]'].includes(origin.hostname))throw Error('外部事件仅投递本机引擎');
  if(historical){
    const progress=readProgress(home,id,p);
    if(!progress)return;
    if(p.stop&&progress.status==='RUNNING'){
      const {owner}=JSON.parse(await readFile(join(home,'config.json'),'utf8'));
      if(!owner)throw Error('本机引擎尚未提供停止入口');
      await fetch(new URL('/v1/runs/'+progress.runId+'/cancel',origin),{method:'POST',redirect:'error',
        headers:{Authorization:'Bearer '+owner,'Content-Type':'application/json'},body:'{}',
        signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])});
      return;
    }
    if(progress.verifiedSha256){
      const proof=JSON.parse(progress.output);
      if(proof.bundle){
        const {id:hash,event,parts}=proof.bundle;
        if(event!==id||!Number.isInteger(parts)||parts<1||parts>128)return;
        const db=new DatabaseSync(join(home,'steer-node','worker-mqtt.db'),{readOnly:true});
        let rows;
        try{
          rows=db.prepare('SELECT part,data FROM rd_blocks WHERE task=? AND event=? AND hash=? ORDER BY part')
            .all(p.development.task,id,hash);
        }finally{db.close()}
        if(rows.length!==parts)return;
        const content=rows.map(r=>r.data).join('');
        if(createHash('sha256').update(content).digest('hex')!==hash)return;
        const size=42000,total=Math.ceil(content.length/size);
        for(let part=0;part<total;part++){
          await send('PLUGIN_ARTIFACT',id,{pluginKey:p.pluginKey,clientId:settings.clientId,
            nativeEvent:p.nativeEvent,runId:progress.runId,hash,part,total,data:content.slice(part*size,(part+1)*size)},id);
        }
      }
    }
    return send('PLUGIN_PROGRESS',id,{pluginKey:p.pluginKey,clientId:settings.clientId,...progress},id);
  }
  const response=await fetch(new URL('/v1/events',origin),{method:'POST',redirect:'error',
    headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},
    signal:AbortSignal.any([signal,AbortSignal.timeout(5000)]),
    body:JSON.stringify({id:'steer-'+id,type:p.type,subject:p.subject,summary:p.summary})});
  if(!response.ok)throw Error('插件事件投递未确认，HTTP '+response.status);
  const {event}=await response.json();
  if(!Number.isSafeInteger(event)||event<1)throw Error('引擎尚未提供有效的事件编号');
  await send('PLUGIN_EVENT_ACCEPTED',id,{pluginKey:p.pluginKey,nativeEvent:String(event),clientId:settings.clientId},id);
}
