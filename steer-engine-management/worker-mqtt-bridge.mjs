import {BaseRecheck} from './rd-base-recheck.mjs';
import {scopeNothing} from './rd-scope-receipt.mjs';
import {confirmed} from './branch-rounds.mjs';
import {preparationGate} from './worker-preparation.mjs';
import {EnvironmentUnavailable} from './rd-checks.mjs';
import {saveWorkDraft} from './rd-draft.mjs';
import {primaryHandler} from './primary-worker.mjs';
import {discussionTopics,discussionHandler} from './live-discussion.mjs';
import {cleanupHandler} from './branch-cleanup.mjs';
import {exhausted} from './development-handoff.mjs';
import {BranchConflictError,DeliveryError} from './development-github.mjs';
import {upload,download} from './development-bundle.mjs';
// 本机原生 Autoloop Worker 仍用原生协议。跨机请求只能由本 Worker MQTT 连接发出。
import {SkillUnavailable,prepareDevelopment,prove,deliver,saveDraft,restoreDelivery} from './development-work.mjs';
import {createServer} from 'node:http';
import {randomUUID,timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {MAX_PACKET,requestClient,runtimeEnvelope,runtimeQuery,workerTopics} from './worker-mqtt-transport.mjs';

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LOCAL_STATE = 'steer-node/worker-mqtt-loopback.json';
const reply = (res,status,body) => res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'})
  .end(JSON.stringify(body));

// 不领取新工作。原生执行器补写回执会重算单轮超时，提交仍须核对整次修复的绝对时限。
export function deliveryGuard(rpc,run,signal,deadline){
  const guard=()=>{
    signal.throwIfAborted();
    if(deadline!==undefined&&(!Number.isSafeInteger(deadline)||deadline<=Date.now()))
      throw new DeliveryError('自动修复已超时，已暂停交付');
  };
  return async()=>{
    guard();
    const query=new URLSearchParams({claim:randomUUID(),capacity:'0',running:String(run),wait:'0'});
    const {packet}=runtimeEnvelope('GET','/v1/work?'+query);
    const answer=await rpc.request(packet,{timeout:8000,signal});
    guard();
    const cancelled=answer?.payload?.cancel;
    if(answer?.status!==200||!answer.payload||answer.payload.job||
       cancelled!=null&&(!Array.isArray(cancelled)||cancelled.some(id=>String(id)===String(run))))
      throw new DeliveryError('无法确认本轮仍在执行，已暂停交付');
  };
}

// 普通开发、自动返工和提审共用真实的取消检查。领取请求在接单后已经结束，交付须绑定新的请求。
export function deliverRun(rpc,run,scope,payload,worker,request){
  const nothing=payload.outcome==='nothing';
  if(scope.delivery&&scope.scopeNothing!==nothing)throw new DeliveryError('同轮交付类型变化，请核查原回执');
  if(!scope.delivery){
    scope.scopeNothing=nothing;
    const signal=AbortSignal.any([worker,request]);
    if(scope.input.githubDelivery)scope.checkActive=deliveryGuard(rpc,run,signal,scope.input.repair?.deadline);
    scope.delivery=deliver(scope,payload.summary,
      transfer=>upload(rpc,{run,token:scope.token},signal,transfer),signal,payload);
  }
  return scope.delivery;
}

// 领取后在可信进程完成交付，不向模型转交任务。进入发布和逐仓写入前确认取消状态。
export async function recoverRun(rpc,job,scope,signal){
  const {run,token}=job;
  scope.checkActive=deliveryGuard(rpc,run,signal);
  const summary=restoreDelivery(scope);
  const proof=await deliver(scope,summary,transfer=>upload(rpc,job,signal,transfer),signal);
  const result=runtimeEnvelope('POST','/v1/runs/'+run+'/result',{token,payload:{outcome:'done',summary}});
  result.packet.proof=proof;
  const response=await rpc.request(result.packet,{timeout:result.timeout,signal});
  return response?.status===200;
}

// 仅重试交付沿用服务端精确匹配的故障后缀。
export function withDraftNote(summary){
  const message=String(summary||'').slice(0,440);
  if(message.endsWith('有未列入清单的修改或删除，未推送')||message.endsWith('网络重试已达上限，请核对远端后再交付'))
    return message.replace(/^交付待核对，/,'交付待核对，已保留本轮草稿。');
  return message+' 已保留本轮草稿。';
}

export function preparationFailure(input,error) {
  // 受管仓库交付依赖 Unix 文件所有者校验和工具链。不能用本机的登录身份代替交付授权。
  if (process.platform==='win32' && input?.githubDelivery)
    return {outcome:'cancelled',summary:'此 Windows 节点仅接普通 Codex 工作，请将 GitHub 交付改派给支持该流程的节点。'};
  // 同一事件的仓库版本已冻结，重复领取无法消除冲突。交回平台核对，保留显式重试。
  if(input?.deliveryOnly){
    return {outcome:'cancelled',summary:'交付待核对，仅重试交付已停止。'+(error instanceof DeliveryError?
      error.message.slice(0,380):'请核对原 Worker、文件和归档，未启动模型')};
  }
  if(input?.repair){
    return {outcome:'cancelled',summary:'交付待核对，'+(error instanceof DeliveryError?
      error.message.slice(0,430):'自动修复准备失败，请核对草稿和执行环境。')};
  }
  if(input?.handoff && (error instanceof EnvironmentUnavailable||error instanceof BranchConflictError||error instanceof SkillUnavailable||
      input.kickoff&&error instanceof DeliveryError)){
    return {outcome:'cancelled',summary:'交付待核对，'+error.message.slice(0,430)};
  }
  return {outcome:'failed',error:error instanceof DeliveryError?error.message:'核对已确认工作目录、基准分支与 Skill 安装后重试'};
}

// 引擎按调度组提供 open，里面可能有别的邮件甚至未送达的提醒。
// 单封新信独立分诊，续办、定时和混合任务仍使用引擎的完整上下文。
export function isolateMailTriage(context) {
  if (context?.events?.length !== 1 || context.answers?.length || context.timers?.length) return;
  const [event] = context.events;
  if (event.source === 'steer-mail' && event.type === 'mail.received') {
    context.open = [];
  }
}

export function currentWorkerBridge(home, workerKey, engineId) {
  try {
    const {origin,key,engineId:target,pid} = JSON.parse(readFileSync(join(home,LOCAL_STATE),'utf8'));
    const matches = key === workerKey && target === engineId && /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin) &&
      Number.isSafeInteger(pid) && pid > 0;
    if (matches) {process.kill(pid,0);return origin;}
  } catch {}
  throw new Error('本机 Worker MQTT 桥尚未运行');
}

async function smallBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_PACKET) throw new Error('请求过大');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function startWorkerMqttBridge({home,config,signal,log}) {
  const connection = config.steerMqtt;
  if (!connection) return;
  const worker = config.worker;
  const scopes = new Map();
  const preparations=preparationGate(home);
  if (config.url !== 'http://127.0.0.1' || worker?.name !== connection.workerKey ||
      typeof worker.key !== 'string' || !TOKEN.test(worker.key) || !connection.clientId ||
      !connection.password || connection.username !== 'steer-managed-'+connection.clientId) {
    throw new Error('Worker MQTT 本机配置无效');
  }
  const topics = workerTopics(connection.engineId,connection.workerKey);
  const sealing=new Map();
  const handleCleanup=cleanupHandler(home,connection,task=>signal.aborted||[...scopes.values()].some(s=>s.task===task));
  const cleanup=async command=>{
    // 仅最终删除操作等待本任务封存，避免按旧清单回收。正常提审和后续接单不等待。
    if(command.payload?.op==='DELETE')await Promise.allSettled([...sealing]
      .filter(([scope])=>scope.task===command.payload.task).map(([,pending])=>pending));
    return handleCleanup(command);
  };
  const windows=process.platform==='win32';
  const chatTopics=discussionTopics(connection);
  const live=discussionHandler({home,signal});
  const primary=primaryHandler({home,connection,signal,preparations});
  const discussion=chatTopics && {...chatTopics,handle:(message,send)=>
    message?.type==='RD_PRIMARY'?primary(message,send):live(message,send)};
  const rpc = requestClient(connection,topics,{signal,cleanup:windows ? undefined : cleanup,discussion,log:code=>log('Worker MQTT '+code)});
  const descriptor = join(home,LOCAL_STATE);
  const incarnation = randomUUID();
  let updated = 0;
  let origin;
  let probeTimer;
  let probing = false;
  function writeDescriptor(authenticatedAt) {
    const temp = descriptor + '.' + incarnation;
    writeFileSync(temp,JSON.stringify({origin,key:worker.name,engineId:connection.engineId,
      pid:process.pid,authenticatedAt}),{mode:0o600});
    renameSync(temp,descriptor);
  }
  function authenticated() {
    const now = Date.now();
    if (now-updated <= 10000) return;
    try {
      writeDescriptor(new Date(now).toISOString());
      updated = now;
      clearInterval(probeTimer);
    } catch (error) {log('Worker MQTT 状态写入失败 '+error.code);}
  }
  async function probe() {
    if (signal.aborted || updated || probing || !rpc.ready()) return;
    probing = true;
    try {
      // 首次普通 long poll 可能在空队列中等待 50 秒。快速验证走同一原生鉴权和心跳入口。
      const query = '/v1/work?' + new URLSearchParams({claim:'steer-ready-'+incarnation,capacity:'0',wait:'0'});
      const {packet} = runtimeEnvelope('GET',query);
      const response = await rpc.request(packet,{timeout:8000,signal});
      if (response?.type === 'WORKER_RPC_RESULT' && response.status === 200 && response.payload?.job === null) {
        authenticated();
      }
    } finally {probing = false;}
  }
  const server = createServer(async(req,res)=>{
    const kind = runtimeQuery(req.method,req.url);
    if (!kind||req.url.endsWith('/bundle')) return reply(res,404,{error:'Worker MQTT 桥没有此操作'});
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token || !TOKEN.test(token) ||
        (kind !== 'run' && !timingSafeEqual(Buffer.from(worker.key),Buffer.from(token)))) {
      return reply(res,401,{error:'需要本机 Worker 密钥'});
    }
    let payload;
    if (req.method === 'POST') {
      try {payload = await smallBody(req);} catch {return reply(res,400,{error:'Worker 请求正文无效'});}
    }
    const cancel = new AbortController();
    res.once('close',()=>cancel.abort());
    const {packet,timeout} = runtimeEnvelope(req.method,req.url,{payload,...(kind === 'run' && {token})});
    if(kind==='work'){packet.handoffVersion=1;packet.developmentVersion=1;packet.agentDefaultsVersion=1;packet.githubVersion=1;packet.migrationVersion=1;}
    const run=Number(req.url.split('/')[3]);
    const active=scopes.get(run);
    const finishing=kind==='run'&&req.url.endsWith('/result')&&active&&active.token===token;
    if(finishing)closeChecks(active);
    // 旁路只接受本轮答复，模型附带的通知、续办和其他原生指令均不透传。
    if(finishing&&active.inquiry&&payload?.outcome==='done'){
      payload={outcome:'done',summary:payload.summary};
      packet.payload=payload;
    }
    if(finishing&&active.input.workDraft&&(payload?.outcome==='failed'||exhausted(payload))){
      active.savedWork??=saveWorkDraft(home,active);
      // 有可接续源码时结束本次领取。原生自动重派相同事件将失去新的草稿身份。
      if((await active.savedWork).saved&&payload?.outcome==='failed'&&!exhausted(payload)){
        packet.payload={outcome:'cancelled',summary:'交付待核对，执行器中断，请检查运行记录后重试当前步骤。'};
        packet.expiresAt=new Date(Date.now()+timeout).toISOString();
      }
    }
    if(kind==='run'&&req.url.endsWith('/result')&&active?.input.handoff&&active.token===token&&exhausted(payload)){
      // 原生 failed 会再次调度同一模型。终止本次领取，由平台保留待核对和显式重试入口。
      let note='没有可传递的文本草稿，请核对原工作区';
      try{
        const draft=await (active.draft??=saveDraft(active));
        if(draft){
          await upload(rpc,{run,token},cancel.signal,draft);
          const bundle={id:draft.id,parts:draft.parts,event:active.event};
          packet.draft={event:active.event,output:JSON.stringify({bundle})};
          note='已保存可交接的文本草稿，其他文件请核对原工作区';
        }
      }catch{note='草稿上传失败，请核对原工作区';}
      packet.payload={outcome:'cancelled',summary:'模型额度耗尽，'+note+'。切换模型后重试或改派。'};
      packet.expiresAt=new Date(Date.now()+timeout).toISOString();
    }
    const scopeCheck=finishing&&scopeNothing(active,payload);
    if(kind==='run'&&req.url.endsWith('/result')&&scopes.has(run)&&(payload?.outcome==='done'||scopeCheck)){
      try{
        const scope=scopes.get(run);
        if (scope.token!==token) return reply(res,401,{error:'运行凭证不匹配'});
        const proof=scope.input.githubDelivery||scope.input.kickoff ?
          await deliverRun(rpc,run,scope,payload,signal,cancel.signal) : prove(scope,payload.summary);
        if(proof?.transfer){
          await upload(rpc,{run,token},cancel.signal,proof.transfer);
          delete proof.transfer;
        }
        if(!proof&&(scope.inquiry||scope.input.handoff))throw new DeliveryError('未取得可核对的成果或交接记录');
        // 降为 blocked 时，用实测结论同步原生摘要，否则引擎无法核对同一份回执。
        if(scopeCheck)packet.payload={outcome:'done',summary:proof.summary};
        else if(proof&&proof.summary!==payload.summary)packet.payload={...packet.payload,summary:proof.summary};
        packet.proof=proof;
      }catch(error){
        if(finishing&&active.input.workDraft){
          active.savedWork??=saveWorkDraft(home,active);
          await active.savedWork;
        }
        // 只接收节点在写入前抛出的类型。failed 由原生执行器重领，二次领取不能再触发。
        if(finishing&&active.firstClaim&&error instanceof BaseRecheck){
          packet.payload={outcome:'failed',error:error.message};
        }else if(active?.inquiry){
          packet.payload={outcome:'cancelled',summary:'答复记录不完整，请再次提问。原成果未改变。'};
        }else if(scopes.get(run)?.input.handoff&&!(error instanceof DeliveryError)){
          packet.payload={outcome:'cancelled',summary:'交付待核对，文件或归档校验中断，请核对原工作区和远端提交'};
        }else if(scopes.get(run)?.input.handoff&&error instanceof DeliveryError){
          packet.payload={outcome:'cancelled',summary:'交付待核对，'+error.message.slice(0,430)};
        }else if(scopes.get(run)?.input.githubDelivery||scopes.get(run)?.input.handoff||scopes.get(run)?.input.kickoff) {
          packet.payload={outcome:'failed',error:error instanceof DeliveryError ?
            error.message.slice(0,480):'GitHub 交付校验失败，请核对成果清单、分支和权限'};
        }
      }
      packet.expiresAt=new Date(Date.now()+timeout).toISOString();
    }
    if(finishing&&active.savedWork&&packet.payload?.outcome==='cancelled'&&(await active.savedWork).saved){
      packet.payload.summary=withDraftNote(packet.payload.summary);
    }
    let poll;
    try{
      if(kind==='work')poll=preparations.begin(packet);
      const answer = await rpc.request(packet,{timeout,signal:cancel.signal});
      if (cancel.signal.aborted) return;
      if (answer?.type !== 'WORKER_RPC_RESULT' || !Number.isInteger(answer.status) ||
          answer.status < 200 || answer.status > 599) return reply(res,503,{error:'Worker MQTT 通道未就绪'});
      if (kind === 'work' && answer.status === 200) {
        authenticated();
        for(const id of answer.payload?.cancel||[])closeChecks(scopes.get(Number(id)));
        isolateMailTriage(answer.payload?.job?.context);
        const job=answer.payload?.job;
        if(job){
          if(!poll)return reply(res,503,{error:'Worker 心跳不能领取任务'});
          poll.claimed(job);
        }else poll?.release();
        if(job?.development){
          try{
            if (windows && job.development.githubDelivery) throw new DeliveryError('此 Windows 节点不支持 GitHub 交付');
            await download(rpc,job,cancel.signal);
            const {engineId,workerKey,clientId}=connection;
            const preparing=AbortSignal.any([signal,cancel.signal]);
            const checkBranchWrite=deliveryGuard(rpc,job.run,preparing,job.development.repair?.deadline);
            const scope=await prepareDevelopment(home,job,{engineId,workerKey,clientId,checkBranchWrite},signal,preparing);
            if(cancel.signal.aborted){closeChecks(scope);return;}
            if(job.development.deliveryOnly){
              answer.payload.job=null;
              if(!await recoverRun(rpc,job,scope,AbortSignal.any([signal,cancel.signal])))
                return reply(res,503,{error:'交付回执未确认，请核对原运行'});
              poll.release();
            }else{
              closeChecks(scopes.get(job.run));
              scope.token=job.token;
              scopes.set(job.run,scope);
            }
          }catch(error){
            const failure=runtimeEnvelope('POST','/v1/runs/'+job.run+'/result',
              {token:job.token,payload:preparationFailure(job.development,error)});
            const receipt=await rpc.request(failure.packet,{timeout:failure.timeout,signal:cancel.signal});
            if(receipt?.status!==200)return reply(res,503,{error:'准备结果未确认，请核对原运行'});
            poll.release();
            answer.payload.job=null;
          }
        }
      }else if(kind==='run'&&req.url.endsWith('/result')&&answer.status===200){
        // 仅在本轮凭据与回执均获确认后异步回收，磁盘异常不得让已交付任务再次执行。
        if(finishing&&active===scopes.get(run)){
          scopes.delete(run);
          sealing.set(active,confirmed(active,packet,answer).catch(()=>log?.('研发临时副本已保留'))
            .finally(()=>sealing.delete(active)));
        }
        preparations.settled(run,token);
      }
      reply(res,answer.status,answer.payload);
    }catch{
      if(!res.headersSent&&!res.destroyed)reply(res,503,{error:'Worker 领取状态未确认，请稍后重试'});
    }finally{poll?.end();}
  });
  const stop = () => {
    clearInterval(probeTimer);
    server.close();
    server.closeAllConnections();
    preparations.close();
    try {rmSync(descriptor,{force:true});} catch {}
  };
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    origin = 'http://127.0.0.1:' + server.address().port;
    writeDescriptor();
    probeTimer = setInterval(()=>{void probe();},250);
    probeTimer.unref();
    signal.addEventListener('abort',stop,{once:true});
    if (signal.aborted) stop();
    log('已启动本机回环桥；引擎通信使用 Worker MQTT');
    return origin;
  } catch (error) {
    rpc.stop();
    stop();
    throw error;
  }
}


function closeChecks(scope){
  scope?.ui?.close();
  scope?.verification?.close();
}
