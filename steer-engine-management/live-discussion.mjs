// 快速讨论与常规派单使用不同主题。无工作目录、仓库凭据和业务操作入口。
import {UUID,workerTopics} from './worker-mqtt-transport.mjs';

export function discussionTopics(connection) {
  const {engineId,workerKey,clientId} = connection;
  if (typeof clientId !== 'string' || !/^[a-z0-9_-]+-steer-worker-[a-f0-9]{32}$/.test(clientId)) return;
  const {up} = workerTopics(engineId,workerKey);
  const base = up.slice(0,-'/up/runtime'.length)+'/sessions/'+clientId;
  return {up:base+'/up/chat',down:base+'/down/chat'};
}

// 每帧带累计文本。相同 requestId 在有效期内只运行一次，断线不自动重发问题。
export function discussionHandler({home,signal,load=()=>import('./live-codex.mjs')}) {
  const recent = new Map();
  let busy = false;
  let adapter;
  signal.addEventListener('abort',()=>adapter?.closeLiveCodex({home}),{once:true});
  return async function discuss(message,send) {
    const {requestId,sessionId,expiresAt,prompt} = message ?? {};
    const now = Date.now();
    if (signal.aborted || message?.schemaVersion!==1 || message.type!=='RD_CHAT' ||
        typeof requestId!=='string' || !UUID.test(requestId) || typeof sessionId!=='string' || !UUID.test(sessionId) ||
        typeof prompt!=='string' || !prompt.trim() || Buffer.byteLength(prompt)>65536 ||
        !Number.isSafeInteger(expiresAt) || expiresAt<=now || expiresAt>now+90000) return;
    for (const [id,end] of recent) if (end<=now) recent.delete(id);
    if (recent.has(requestId) || recent.size>=128) return;
    recent.set(requestId,expiresAt);
    const frame=(status,text='')=>send({schemaVersion:1,type:'RD_CHAT_RESULT',requestId,sessionId,status,text});
    if (busy) return frame('FAILED');
    busy=true;
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(Math.min(64000,expiresAt-now))]);
    try {
      await frame('STREAMING');
      deadline.throwIfAborted();
      adapter ??= await load();
      deadline.throwIfAborted();
      let next=0, text='';
      const full=await adapter.streamLiveCodex({home,sessionId,prompt,signal:deadline,onDelta:async delta=>{
        deadline.throwIfAborted();
        text+=delta;
        if (text.length>12000) throw new Error('答复过长');
        if (Date.now()>=next && text && !/[\ud800-\udbff]$/.test(text)) {
          next=Date.now()+150;
          await frame('STREAMING',text);
        }
      }});
      deadline.throwIfAborted();
      if (typeof full!=='string' || !full.trim() || full.length>12000 || !full.startsWith(text)) {
        throw new Error('对话中断');
      }
      await frame('DONE',full);
    } catch {
      // Worker 停止时已整体清退。旧连接的迟到异常不得再关闭新连接的同编号会话。
      if (!signal.aborted) {
        adapter?.closeLiveCodex({home,sessionId});
        await frame('FAILED');
      }
    } finally {
      busy=false;
    }
  };
}
