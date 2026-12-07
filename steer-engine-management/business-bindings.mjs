import {readFile,writeFile,rename,mkdir} from 'node:fs/promises';
import {join} from 'node:path';

const pluginKey=/^(?:steer-mail|steer-ext-[1-9][0-9]{0,18})$/;
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// 节点按引擎代次保存配置。重发可再次确认，迟到的旧申请不能覆盖新设置。
export async function applyBusinessBinding(home,settings,m,send) {
  const p=m?.payload;
  const start=Date.parse(m.createdAt),end=Date.parse(m.expiresAt),now=Date.now();
  if(m.tenant!=='steer'||m.schemaVersion!==1||m.engineId!==settings.engineId||m.engineEpoch!==settings.engineEpoch||
      !uuid.test(m.operationId)||m.traceId!==m.operationId||!pluginKey.test(p?.pluginKey)||
      !/^[1-9][0-9]{0,18}$/.test(p.generation)||typeof p.bound!=='boolean'||
      !Number.isFinite(start)||!Number.isFinite(end)||start>now+30000||end<=now||end<=start||end-start>301000)return;
  const dir=join(home,'steer-node');await mkdir(dir,{recursive:true,mode:0o700});
  const file=join(dir,'business-bindings.json');
  let state={};
  try{state=JSON.parse(await readFile(file,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
  if(state.engineEpoch!==settings.engineEpoch)state={engineEpoch:settings.engineEpoch,bindings:{}};
  const old=state.bindings[p.pluginKey];
  if(old && (BigInt(old.generation)>BigInt(p.generation)||
     old.generation===p.generation && (old.bound!==p.bound||old.operationId!==m.operationId)))return;
  state.bindings[p.pluginKey]={generation:p.generation,bound:p.bound,operationId:m.operationId};
  await writeFile(file+'.tmp',JSON.stringify(state),{mode:0o600});await rename(file+'.tmp',file);
  await send('PLUGIN_BOUND',m.operationId,p,m.traceId);
}

// 每个外部来源独立授权；按平台事件号调原生幂等入口，再回传真实事件编号。
export async function submitBusinessEvent(home,settings,m,send,signal) {
  const p=m?.payload, id=m.operationId, start=Date.parse(m.createdAt),end=Date.parse(m.expiresAt),now=Date.now();
  if(m.tenant!=='steer'||m.schemaVersion!==1||m.engineId!==settings.engineId||m.engineEpoch!==settings.engineEpoch||
    !/^[1-9][0-9]{0,18}$/.test(id)||id!==m.traceId||!/^steer-ext-[1-9][0-9]{0,18}$/.test(p?.pluginKey)||
    !Number.isFinite(start)||!Number.isFinite(end)||start>now+30000||end<=now||end<=start||end-start>301000)return;
  const state=JSON.parse(await readFile(join(home,'steer-node','business-bindings.json'),'utf8'));
  if(state.engineEpoch!==m.engineEpoch||state.bindings[p.pluginKey]?.bound!==true)return;
  const mappingFile=process.env.STEER_EXTERNAL_SOURCE_KEYS_FILE;
  if(!mappingFile)throw Error('尚未配置外部插件来源凭据引用');
  const refs=JSON.parse(await readFile(mappingFile,'utf8'));
  if(!Object.hasOwn(refs,p.pluginKey))throw Error('目标外部来源缺少专用授权');
  const secret=(await readFile(refs[p.pluginKey],'utf8')).trim();
  const origin=new URL(JSON.parse(await readFile(join(home,'config.json'),'utf8')).url);
  if(!['127.0.0.1','localhost','[::1]'].includes(origin.hostname))throw Error('外部事件仅投递本机引擎');
  const response=await fetch(new URL('/v1/events',origin),{method:'POST',redirect:'error',
    headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},
    signal:AbortSignal.any([signal,AbortSignal.timeout(5000)]),
    body:JSON.stringify({id:'steer-'+id,type:p.type,subject:p.subject,summary:p.summary})});
  if(!response.ok)throw Error('插件事件投递未确认，HTTP '+response.status);
  const {event}=await response.json();
  if(!Number.isSafeInteger(event)||event<1)throw Error('引擎尚未提供有效的事件编号');
  await send('PLUGIN_EVENT_ACCEPTED',id,{pluginKey:p.pluginKey,nativeEvent:String(event)},id);
}
