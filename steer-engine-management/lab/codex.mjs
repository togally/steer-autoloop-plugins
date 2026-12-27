// 一个进程只执行一次 turn。历史由隔离的 app-server 保存，由上层按任务、角色持有 threadId。
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {localServer} from './codex-local.mjs';

const idOk=id=>typeof id==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const cancelled=()=>Object.assign(Error('本轮已停止'),{name:'AbortError'});
function input(text){
  if(typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>524288) throw Error('本轮输入为空或过长');
  return [{type:'text',text}];
}

function verifyThread(reply,cwd,readOnly,threadId,model,leadAccess){
  const {thread,sandbox,activePermissionProfile:profile,runtimeWorkspaceRoots:roots}=reply;
  const local=list=>Array.isArray(list) && list.every(path=>path===cwd);
  if(!idOk(thread?.id) || thread.ephemeral!==false || (threadId && thread.id!==threadId) ||
      reply.cwd!==cwd || thread.cwd!==cwd || (model && reply.model!==model) ||
      profile?.id!=='steer-lab' || reply.approvalPolicy!=='never' || sandbox?.networkAccess!==leadAccess ||
      sandbox.type!==(readOnly?'readOnly':'workspaceWrite') ||
      (!readOnly && (!local(sandbox.writableRoots) || !sandbox.excludeSlashTmp || !sandbox.excludeTmpdirEnvVar)) ||
      !local(roots) || reply.instructionSources?.length!==0 ||
      (thread.environments??[]).some(e=>e.environmentId!=='local'||e.cwd!==cwd||!local(e.runtimeWorkspaceRoots??[])))
    throw Error('Codex 返回的会话、工作目录或隔离权限与本轮不符');
  return thread.id;
}

function failure(stage,error){
  const message=String(error?.message||'');
  if(/login|unauthorized|authentication|401|access token/i.test(message)) return Error('Codex 登录不可用，请检查当前账号');
  if(/quota|rate limit|usage limit|429/i.test(message)) return Error('Codex 额度或速率受限');
  if(/sandbox|permissions/i.test(message)) return Error('Codex 无法建立指定的隔离环境');
  return Error('Codex '+stage+' 失败');
}

// 响应通过 id 独立结算，事件单独排队，避免 onDelta 中补充意见时与 turn/steer 互相等待。
function connection(child,signal){
  const pending=new Map(),events=[];
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
  const failed=Promise.withResolvers(),exit=Promise.withResolvers();
  let sequence=0,done=false,waiter;
  failed.promise.catch(()=>{});
  const fail=err=>failed.reject(err);
  const stop=()=>fail(cancelled());
  const disconnected=()=>fail(Error('Codex 进程已退出或连接中断'));
  signal?.addEventListener('abort',stop,{once:true});
  if(signal?.aborted) stop();
  const send=body=>child.stdin.write(JSON.stringify(body)+'\n');
  child.once('close',()=>{exit.resolve();disconnected();});
  child.on('error',disconnected);
  child.stdin.on('error',disconnected);
  lines.on('error',disconnected);
  lines.on('line',line=>{
    if(done) return;
    if(line.length>8*1024*1024) return fail(Error('Codex 回执超过大小限制'));
    let m;
    try{m=JSON.parse(line);}catch{return fail(Error('Codex 返回非协议数据'));}
    if(!m||typeof m!=='object') return fail(Error('Codex 回执无效'));
    if(m.id!=null){
      if(m.method){
        // 禁止反向申请权限、工具、外部身份以及由 Agent 代替本人作决定。
        send({id:m.id,error:{code:-32601,message:'Not available in this workspace'}});
        return fail(Error('Codex 请求了未经授权的操作'));
      }
      const request=pending.get(m.id);
      if(!request) return;
      pending.delete(m.id);clearTimeout(request.timer);
      if(m.error || !m.result) request.reject(failure(request.method,m.error));
      else request.resolve(m.result);
      return;
    }
    if(waiter){waiter.resolve(m);waiter=null;}
    else if(events.length<4096) events.push(m);
    else fail(Error('Codex 事件积压'));
  });
  async function call(method,params){
    if(done || signal?.aborted) throw cancelled();
    const id=++sequence;
    const p=Promise.withResolvers();
    const timer=setTimeout(()=>{pending.delete(id);p.reject(Error('Codex '+method+' 超时'));},30000);
    pending.set(id,{...p,timer,method});
    send({method,id,params});
    return Promise.race([p.promise,failed.promise]);
  }
  async function next(){
    if(events.length) return events.shift();
    waiter=Promise.withResolvers();
    return Promise.race([waiter.promise,failed.promise]);
  }
  async function close(kill,threadId,turnId){
    done=true;
    signal?.removeEventListener('abort',stop);
    lines.close();
    for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error('本轮已结束'));}
    pending.clear();
    if(!child.stdin.destroyed){
      if(turnId) send({id:++sequence,method:'turn/interrupt',params:{threadId,turnId}});
      child.stdin.end();
    }
    await Promise.race([exit.promise,delay(1000,null,{ref:false})]);
    kill();
  }
  return {send,call,next,close,failed:failed.promise};
}

async function receive(rpc,threadId,turnId,onDelta,ready,steered){
  let text='',itemId,completed=false,missingSystem=false,commandSucceeded=false;
  async function append(part){
    if(typeof part!=='string'||text.length+part.length>1048576||completed) throw Error('Codex 回复分片无效');
    if(part){text+=part;await onDelta?.(part);}
  }
  for(;;){
    const {method,params:p}=await rpc.next();
    if(p?.threadId!==threadId) continue;
    // 部分版本会先回复 turn/start，稍后才真正开始处理输入。
    if(ready && ((method==='turn/started' && p.turn?.id===turnId) || (method==='item/started' && p.turnId===turnId))){
      await ready();
      ready=null;
    }
    if(method==='turn/completed' && p.turn?.id===turnId){
      if(p.turn.status!=='completed') throw failure('执行',p.turn.error);
      if(!completed || !text.trim()) throw Error('Codex 未返回完整答复');
      return {text,...(missingSystem&&!commandSucceeded?{shellBlocked:true}:{})};
    }
    if(p.turnId!==turnId) continue;
    if(method==='error'&&!p.willRetry) throw failure('执行',p.error);
    if(method==='item/started'||method==='item/completed'){
      const item=p.item;
      // 只保留系统启动错误的分类。未执行任何命令时，审查岗不能将其作为业务缺陷。
      if(method==='item/completed'&&item?.type==='commandExecution'){
        if(item.exitCode===0)commandSucceeded=true;
        else if(/\bSYSTEMROOT\b/i.test(item.aggregatedOutput??'')&&
          /\b(?:missing|required|inheritDefaultEnv|not set|not found)\b|缺少/i.test(item.aggregatedOutput??''))
          missingSystem=true;
        continue;
      }
      if(item?.type!=='agentMessage'||(item.phase && item.phase!=='final_answer')) continue;
      // 同一轮中途补充后，服务可能先结束旧消息，再以新编号给出更新答案。
      // 仅接受已确认补充后的完整分界。旧答复不参与决策，不和新消息拼接。
      if(method==='item/started'&&completed&&item.id&&item.id!==itemId&&steered.remaining>0){
        steered.remaining--;
        itemId=undefined;completed=false;text='';
        await onDelta?.('',true);
      }
      if(!item.id || (itemId && itemId!==item.id)) throw Error('Codex 本轮答复标识不一致');
      itemId=item.id;
      if(method==='item/completed'){
        if(typeof item.text!=='string'||!item.text.startsWith(text)) throw Error('Codex 回复与已发送内容不同');
        await append(item.text.slice(text.length));
        completed=true;
      }
    }else if(method==='item/agentMessage/delta' && itemId && p.itemId===itemId){
      await append(p.delta);
    }
  }
}

export async function runTurn({cwd,threadId,prompt,readOnly=true,leadAccess=false,signal,onDelta,onThread,onControl,outputSchema,images=[],env=process.env}){
  const message=input(prompt);
  // 只接受 Worker 读回并核对过的本地 PNG 字节，模型不能指定 URL 或主机路径。
  if(!Array.isArray(images)||images.length>16)throw Error('画面对照数量异常');
  let remaining=18*1024*1024;
  for(const {label,bytes} of images){
    if(!Buffer.isBuffer(bytes)||bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a'||
       (remaining-=bytes.length)<0)throw Error('画面对照内容无效');
    message.push(...input(label),{type:'image',url:'data:image/png;base64,'+bytes.toString('base64')});
  }
  if(threadId!=null && !idOk(threadId)) throw Error('Codex 会话编号无效');
  if(typeof readOnly!=='boolean') throw Error('必须明确本轮读写范围');
  if(signal?.aborted) throw cancelled();
  const server=localServer(cwd,env,readOnly,leadAccess);
  const rpc=connection(server.child,signal);
  let turnId,active=false;
  const steered={remaining:0};
  async function execute(){
    await rpc.call('initialize',{clientInfo:{name:'steer_lab',title:'Worker Lab',version:'1.0.0'},capabilities:{experimentalApi:true}});
    rpc.send({method:'initialized'});
    await rpc.call('account/login/start',server.login);
    const options={cwd:server.cwd,approvalPolicy:'never',permissions:'steer-lab',
      model:server.model,runtimeWorkspaceRoots:[server.cwd]};
    const reply=threadId
      ?await rpc.call('thread/resume',{...options,threadId,excludeTurns:true})
      :await rpc.call('thread/start',{...options,ephemeral:false,dynamicTools:[],selectedCapabilityRoots:[]});
    threadId=verifyThread(reply,server.cwd,readOnly,threadId,server.model,leadAccess);
    await onThread?.(threadId);
    const {turn}=await rpc.call('turn/start',{threadId,input:message,...(outputSchema?{outputSchema}:{})});
    if(!idOk(turn?.id)) throw Error('Codex 没有返回本轮编号');
    turnId=turn.id;
    active=true;
    const ready=()=>onControl?.({steer:async text=>{
      if(!active || signal?.aborted) throw Error('本轮已结束，无法追加意见');
      const result=await rpc.call('turn/steer',{threadId,expectedTurnId:turnId,input:input(text)});
      if(result.turnId!==turnId) throw Error('Codex 未确认本轮补充意见');
      steered.remaining++;
    }});
    const result=await receive(rpc,threadId,turnId,onDelta,ready,steered);
    active=false;
    return {threadId,...result};
  }
  try{
    return await Promise.race([execute(),rpc.failed]);
  }finally{
    const interrupted=active;
    active=false;
    await rpc.close(server.kill,threadId,interrupted?turnId:null);
  }
}
