import {history} from './development-handoff.mjs';
import {liveResources} from './live-resources.mjs';
import {bundleStore} from './development-bundle.mjs';
// 已登记 Worker 的 Broker ACL 各自只允许发布自己的上行主题。
// 引擎按主题取身份，再由 Autoloop 原生 key 投影复核该身份。
import {createHash} from 'node:crypto';
import {chmodSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {decoded,publishPacket,runtimeQuery,UUID,WORKER_KEY,workerTopics} from './worker-mqtt-transport.mjs';
import {attachInput} from './development-run.mjs';
import {isProposal,validateProposal,validProposalResults} from './branch-proposal.mjs';
import {serveWorkerRuntime} from './worker-runtime-relay.mjs';

const HASH = /^[a-f0-9]{64}$/;
const ID = /^[1-9]\d{0,18}$/;
const RUN_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const SEVEN_DAYS = 7*86400_000;
const digest = value => createHash('sha256').update(value).digest('hex');
const workerReply = (status,error) => ({status,payload:{error}});

export function workerMqttHub({home,native,handle,settings,client,send,signal,log}) {
  const {engineId,engineEpoch} = settings;
  const resources=liveResources({home,settings,send,log});
  const topicBase = 'steer/v1/steer/engines/' + engineId + '/workers/';
  const subscription = topicBase + '+/up/runtime';
  const dir = join(home,'steer-node');
  mkdirSync(dir,{recursive:true,mode:0o700});
  const file = join(dir,'worker-mqtt.db');
  const state = new DatabaseSync(file);
  chmodSync(file,0o600);
  state.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS worker_credentials (
      engine_id TEXT NOT NULL, engine_epoch TEXT NOT NULL, worker_key TEXT NOT NULL, hash TEXT NOT NULL,
      PRIMARY KEY(engine_id, engine_epoch, worker_key));
    CREATE TABLE IF NOT EXISTS worker_runs (
      engine_id TEXT NOT NULL, engine_epoch TEXT NOT NULL, worker_key TEXT NOT NULL, run_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
      PRIMARY KEY(engine_id, engine_epoch, worker_key, run_id, token_hash));`);
  const bundles=bundleStore(state);
  const lookup = state.prepare('SELECT hash FROM worker_credentials WHERE engine_id=? AND engine_epoch=? AND worker_key=?');
  const record = state.prepare('INSERT OR IGNORE INTO worker_credentials VALUES (?, ?, ?, ?)');
  const rememberRun = state.prepare('INSERT OR REPLACE INTO worker_runs VALUES (?, ?, ?, ?, ?, ?)');
  const ownsRun = state.prepare('SELECT 1 FROM worker_runs WHERE engine_id=? AND engine_epoch=? AND worker_key=? AND run_id=? AND token_hash=? AND expires_at>?');
  const purgeRuns = state.prepare('DELETE FROM worker_runs WHERE expires_at<=?');
  const nativeKey = native.db.prepare("SELECT hash FROM keys WHERE kind='worker' AND name=?");
  const active = new Map();
  const workersInFlight = new Map();
  const recent = new Map();
  const shutdown = () => {if (state.isOpen) state.close();};
  signal.addEventListener('abort',shutdown,{once:true});
  function currentCredential(workerKey) {
    const registered = lookup.get(engineId,engineEpoch,workerKey);
    return registered && nativeKey.get(workerKey)?.hash === registered.hash ? registered : null;
  }

  async function register(message) {
    const {payload,operationId,traceId,createdAt,expiresAt} = message;
    const {workerKey,credentialSha256} = payload ?? {};
    if (message.type !== 'WORKER_CREDENTIAL_REGISTER' || message.schemaVersion !== 1 || message.tenant !== 'steer' ||
        message.engineId !== engineId || message.engineEpoch !== engineEpoch ||
        typeof operationId !== 'string' || !ID.test(operationId) || !UUID.test(traceId) ||
        typeof workerKey !== 'string' || !WORKER_KEY.test(workerKey) ||
        typeof credentialSha256 !== 'string' || !HASH.test(credentialSha256) ||
        !(Date.parse(createdAt) <= Date.now()+30000 && Date.parse(expiresAt) > Date.now())) return;
    let reasonCode;
    if (typeof handle !== 'function') reasonCode = 'NATIVE_UNAVAILABLE';
    else {
      // keepKeyHash is an upsert. Keep the existence check and write under the native database lock.
      native.db.exec('BEGIN IMMEDIATE');
      try {
        const existing = nativeKey.get(workerKey);
        const previous = lookup.get(engineId,engineEpoch,workerKey);
        if ((existing && existing.hash !== credentialSha256) || (previous && previous.hash !== credentialSha256)) {
          reasonCode = 'WORKER_KEY_CONFLICT';
        } else if (!existing) native.keepKeyHash('worker',workerKey,credentialSha256);
        native.db.exec('COMMIT');
      } catch (error) {
        native.db.exec('ROLLBACK');
        throw error;
      }
      // A retry after a crash here can read the same native hash and restore the MQTT association.
      if (!reasonCode) record.run(engineId,engineEpoch,workerKey,credentialSha256);
    }
    await send('WORKER_CREDENTIAL_RESULT',operationId,{clientId:settings.clientId,workerKey,credentialSha256,
      status:reasonCode ? 'REJECTED' : 'REGISTERED',...(reasonCode && {reasonCode})},traceId);
  }

  async function dispatch(workerKey, query, message) {
    const registered = currentCredential(workerKey);
    if (!registered) {
      return workerReply(401,'Worker MQTT 身份未登记或已失效');
    }
    if (query === 'run') {
      const run = Number(message.path.split('/')[3]);
      if (!RUN_TOKEN.test(message.token ?? '') || !ownsRun.get(engineId,engineEpoch,workerKey,run,digest(message.token),Date.now())) {
        return workerReply(401,'当前 Worker 没有这轮执行凭证');
      }
    }
    const identity=digest(JSON.stringify([engineId,engineEpoch,workerKey,message.path.split('/')[3],message.token]));
    if(query==='run' && message.path.endsWith('/bundle')){
      const payload=bundles.transfer(identity,message.payload||{});
      return payload?{status:200,payload}:workerReply(409,'研发文件不在该运行范围');
    }
    if(query==='run'&&message.path.endsWith('/result')&&message.payload?.outcome==='cancelled'&&message.draft){
      if(!bundles.pause(identity,message.draft))return workerReply(409,'断点交接校验失败');
    }
    const timeout = Math.max(1,Date.parse(message.expiresAt)-Date.now());
    const request = new Request('http://127.0.0.1' + message.path,{
      method:message.method,
      signal:AbortSignal.any([signal,AbortSignal.timeout(timeout)]),
      ...(message.method === 'POST' && {body:JSON.stringify(message.payload ?? null)}),
      ...(query !== 'work' && {headers:{authorization:'Bearer '+(message.token || 'scoped-worker-mqtt')}}),
    });
    if (typeof handle !== 'function') return workerReply(503,'本机原生引擎未运行');
    const response = query === 'directory' ? await serveWorkerRuntime(request,()=>workerKey)
      : await handle(request,{name:workerKey,credentialSha256:registered.hash});
    const payload = await response.json();
    if (query === 'work' && response.ok && payload.job) {
      const {run, token} = payload.job;
      if (!Number.isSafeInteger(run) || run < 1 || !RUN_TOKEN.test(token ?? '')) return workerReply(500,'原生任务凭证格式无效');
      attachInput(home,workerKey,payload.job);
      if(payload.job.development && message.agentDefaultsVersion!==1){
        return workerReply(409,'请先更新 Worker 以正确使用 Agent 默认提示词和 Skill');
      }
      if(payload.job.development?.migration && message.migrationVersion!==1){
        return workerReply(409,'请先更新 Worker 以支持仓库迁移');
      }
      if(payload.job.development?.githubDelivery && message.githubVersion!==1){
        return workerReply(409,'请先更新 Worker 以支持 GitHub 分仓交付');
      }
      if(payload.job.development&&message.developmentVersion!==1){
        return workerReply(409,'请先更新 Worker 以支持独立研发工作区');
      }
      let checkingHistory=!!payload.job.development?.handoff;
      try {
        if(checkingHistory){
          if(message.handoffVersion!==1)throw Error('交接协议版本不符');
          history(join(dir,'development'),payload.job.development);
          checkingHistory=false;
        }
        await resources.apply(workerKey,payload.job);
      } catch {
        const error=checkingHistory?'交付待核对，请检查前序记录、引擎与 Worker 版本':'执行资源未通过校验，请检查引擎连接和已发布绑定';
        const failed=await handle(new Request('http://127.0.0.1/v1/runs/'+run+'/result',{
          method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
          body:JSON.stringify(checkingHistory?{outcome:'cancelled',summary:error}:{outcome:'failed',error})
        }),{name:workerKey,credentialSha256:registered.hash});
        log('资源校验失败 run='+run+' 回执状态='+failed.status);
        return workerReply(503,error);
      }
      if(payload.job.development)bundles.bind(digest(JSON.stringify([engineId,engineEpoch,workerKey,String(run),token])),payload.job);
      purgeRuns.run(Date.now());
      rememberRun.run(engineId,engineEpoch,workerKey,run,digest(token),Date.now()+SEVEN_DAYS);
    }
    if(query==='run'&&message.path.endsWith('/result')&&response.ok&&message.proof&&message.payload?.outcome==='done'){
      const run=Number(message.path.split('/')[3]);
      const {event,summary,hash,output}=message.proof;
      if(typeof output==='string'&&output.length<=7000&&digest(output)===hash&&/^[1-9][0-9]{0,18}$/.test(event)
          &&typeof summary==='string'&&message.payload.summary===summary&&bundles.verify(identity,message.proof)){
        // 原生任务返回 200 不代表成果已入档。仅在本轮完整回执落盘且读回一致时确认可回收。
        const path=join(dir,'development','proof-'+run+'.json');
        const record=JSON.stringify({worker:workerKey,event,summary,hash,output});
        try{
          try{writeFileSync(path,record,{flag:'wx',mode:0o600,flush:true});}
          catch(error){if(error.code!=='EEXIST')throw error;}
          if(readFileSync(path,'utf8')===record)return {status:response.status,payload,storedProof:hash};
        }catch{/* 重发不覆盖原记录。无确认时节点保留现场。 */}
      }
      return {status:response.status,payload,storedProof:null};
    }
    return {status:response.status,payload};
  }

  async function cleanup(command){
    const {operationId,traceId,createdAt,expiresAt,payload}=command;
    const worker=payload?.workerKey;
    if(command.type!=='BRANCH_CLEANUP'||command.schemaVersion!==1||command.tenant!=='steer'||
       command.engineId!==engineId||command.engineEpoch!==engineEpoch||!UUID.test(operationId)||
       operationId!==traceId||!WORKER_KEY.test(worker)||!currentCredential(worker)||
       !(Date.parse(createdAt)<=Date.now()+30000&&Date.parse(expiresAt)>Date.now()))return;
    const packet={...command,requestId:operationId};
    if(isProposal(payload.op)){
      try{validateProposal(packet);}catch{return;}
    }
    await publishPacket(client,workerTopics(engineId,worker).down,packet,60);
  }

  function message(topic,bytes,packet) {
    if (resources.message(topic,bytes,packet)) return true;
    if (!topic.startsWith(topicBase) || !topic.endsWith('/up/runtime')) return false;
    const workerKey = topic.slice(topicBase.length,-'/up/runtime'.length);
    if (signal.aborted || !WORKER_KEY.test(workerKey)) return true;
    const data = decoded(packet,bytes);
    if(data?.type==='BRANCH_CLEANUP_RESULT'){
      if(isProposal(data.op)&&(!validProposalResults(data.results)||data.local!==undefined||
          !UUID.test(data.task)||!ID.test(data.event)))return true;
      if(data.engineId===engineId && data.engineEpoch===engineEpoch && data.workerKey===workerKey &&
          currentCredential(workerKey) && Array.isArray(data.results) && data.results.length<=32){
        send(data.type,data.requestId,{clientId:settings.clientId,workerKey,task:data.task,event:data.event,
          op:data.op,results:data.results,local:data.local},data.requestId).then(()=>{
            // 区分 Worker 结果已发送与服务端已确认，日志只保留事件号和逐仓枚举。
            if(isProposal(data.op))log?.('研发提审回执已发送 event='+data.event+' '+data.results.map(r=>r.state).join(','));
          }).catch(()=>log?.('分支核对回执转发失败'));
      }
      return true;
    }
    if (!data || data.type !== 'WORKER_RPC' || typeof data.path !== 'string') return true;
    const query = runtimeQuery(data.method,data.path);
    const remaining = Date.parse(data.expiresAt)-Date.now();
    if (!query || !(remaining > 0 && remaining <= 70000)) return true;
    const key = workerKey+':'+data.requestId;
    const checksum = digest(bytes);
    const {down} = workerTopics(engineId,workerKey);
    const same = active.get(key) || recent.get(key);
    if (same && same.checksum !== checksum) return true;
    const waiting = workersInFlight.get(workerKey) || 0;
    if (!same && (active.size >= 256 || waiting >= 8)) return true;
    const answer = same?.answer || dispatch(workerKey,query,data).catch(error=>{
      log('Worker MQTT 原生请求失败 '+(error.code || error.name));
      return workerReply(503,'本机原生引擎暂不可用');
    });
    if (!same) {
      workersInFlight.set(workerKey,waiting+1);
      active.set(key,{checksum,answer});
    }
    answer.then(result=>{
      if (active.delete(key)) {
        const count = workersInFlight.get(workerKey);
        if (count > 1) workersInFlight.set(workerKey,count-1);
        else workersInFlight.delete(workerKey);
      }
      if (recent.size >= 64) recent.delete(recent.keys().next().value);
      recent.set(key,{checksum,answer});
      if (!signal.aborted && Date.parse(data.expiresAt) > Date.now()) {
        const reply = currentCredential(workerKey) ? result : workerReply(401,'Worker MQTT 身份未登记或已失效');
        return publishPacket(client,down,{schemaVersion:1,type:'WORKER_RPC_RESULT',requestId:data.requestId,...reply},15);
      }
    }).catch(error=>log('Worker MQTT 回包失败 '+(error.code || error.name)));
    return true;
  }
  return {subscription,register,cleanup,message};
}
