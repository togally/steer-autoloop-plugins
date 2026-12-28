// 只从平台签发的本节点会话接收整单指令。与本机验证页共享执行器，不启动其 HTTP 服务或 MQTT broker。
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {getSnapshot,launchSettings,verifyIsolation,workerRoot} from './worker-runtime.mjs';
import {PrimaryWorker,reason} from './lab/worker.mjs';
import {hash,preview,store,uuid} from './lab/files.mjs';
import {privateDir} from './lab/private-directory.mjs';
import {existingHooks} from './lab/existing.mjs';
import {projectHooks} from './lab/project.mjs';
import {runTurn} from './lab/codex.mjs';

const actions=new Set(['list','status','start','message','pause','resume','cancel','approve','reject','evidence','file']);
const nonblank=(x,max)=>typeof x==='string'&&x.trim().length>0&&x.length<=max&&!x.includes('\0');
function check(ok,why='主任务指令无效'){
  if(!ok)throw Error(why);
}
function catalog(source){
  const {revision,roles}=source??{};
  const invalid='角色、提示词或手册不完整，请检查研发配置';
  check(nonblank(revision,256)&&Array.isArray(roles)&&roles.length>0&&roles.length<=64,invalid);
  const names=new Set();
  for(const role of roles){
    check(nonblank(role?.name,128)&&!names.has(role.name)&&nonblank(role.promptKey,128)&&
      nonblank(role.prompt,24000)&&nonblank(role.promptVersion,256)&&Array.isArray(role.skills),invalid);
    names.add(role.name);
    const seen=new Set();
    for(const skill of role.skills){
      check(nonblank(skill?.name,160)&&!seen.has(skill.name)&&nonblank(skill.body,131072)&&
        nonblank(skill.version,256),invalid);
      seen.add(skill.name);
    }
  }
  for(const key of ['steer-lead-role','steer-qa-role','steer-review-role'])
    check(roles.filter(r=>r.promptKey===key).length===1,invalid);
  return {source:'steer',revision,roles};
}

// 任务标识与工作区绑定，不接受下行传入的绝对路径、账号、工具或模型参数。
async function openWorker({home,connection,partition}){
  const runtime=launchSettings(home);
  check(runtime.codex&&runtime.codexHome,'当前节点没有可用的 Codex');
  const snapshot=await getSnapshot(home);
  check(snapshot.workerKey===connection.workerKey&&snapshot.workingRootStatus==='CONFIRMED','节点工作目录尚未确认');
  const base=workerRoot(snapshot.workingRoot,runtime);
  const parent=join(base,'.steer-primary');
  privateDir(parent);
  const path=join(parent,partition);
  privateDir(path);
  const file=join(path,'project.json');
  if(!existsSync(file))store(file,{version:1,instructions:
    '按本单目标和适用手册规划可独立运行和核验的项目，遵守用户指定的技术约束。仅交付本机仓库候选，禁止外发。不具备的能力明确说明，不能声称已经提交远程或上线。'});
  const env={...process.env,STEER_LAB_HOME:path,STEER_CODEX_BIN:runtime.codex,STEER_CODEX_SCRIPT:runtime.codexScript,
    STEER_CODEX_HOME:runtime.codexHome,STEER_WINDOWS_SANDBOX:runtime.windowsSandbox};
  const worker=new PrimaryWorker({home:path,production:true,leadAccess:runtime.formalLeadAccess===true,notify(){},
    readCatalog:async()=>({source:'steer',revision:'',roles:[]}),
    ...existingHooks(path,projectHooks(path,{production:true})),invoke:options=>runTurn({...options,env})});
  await worker.init();
  return {worker,async beforeRun(){
    const current=await getSnapshot(home);
    check(current.workerKey===connection.workerKey&&current.workingRootStatus==='CONFIRMED'&&
      workerRoot(current.workingRoot,runtime)===base,'工作目录已变化，请重新连接节点');
    verifyIsolation(runtime,base);
  }};
}

const summary=({id,title,status,version,phase,updatedAt,projectId,projectName,issueId})=>
  ({id,title,status,version,phase,updatedAt,projectId,projectName,issueId});
const length=o=>JSON.stringify(o).length;
function details(t,offset){
  const task={...summary(t),messages:[],files:[],error:t.error,summary:t.verification?.summary,visual:t.visual,previewEntry:t.previewEntry};
  for(const {role,text,at} of t.messages.slice().reverse()){
    const line={role,text,at};
    if(length(line)>5600)line.text=text.slice(0,880)+'…';
    if(length(task)+length(line)>7600)break;
    task.messages.unshift(line);
  }
  for(const f of t.files.slice(offset)){
    if(length(task)+length(f)>11400){task.moreFiles=true;break;}
    task.files.push(f);
  }
  return {ok:true,task};
}
function chunk(text,offset){
  check(offset<=text.length&&!/[\udc00-\udfff]/.test(text.charAt(offset)));
  let end=Math.min(text.length,offset+10000);
  while(length(text.slice(offset,end))>11400)end=offset+Math.floor((end-offset)/2);
  if(/[\ud800-\udbff]/.test(text.charAt(end-1)))end--;
  return {ok:true,content:text.slice(offset,end),more:end<text.length};
}
async function command(state,body,id,expires,signal){
  const {worker,beforeRun}=state;
  const {action,taskId,version,text,name,offset=0}=body;
  check(Number.isSafeInteger(offset)&&offset>=0);
  const start=action==='start';
  if(action==='list'){
    const all=worker.snapshot().tasks;
    const tasks=[];
    for(const t of all.slice(offset,offset+40)){
      const row=summary(t);
      if(length(tasks)+length(row)>11400)break;
      tasks.push(row);
    }
    return {ok:true,tasks,more:offset+tasks.length<all.length};
  }
  const target=start?id:taskId;
  check(uuid(target));
  const existing=worker.tasks.get(target);
  check(start||existing?.scope==='formal','找不到本单，请核对节点');
  if(action==='file'){
    check(nonblank(name,1024));
    return chunk(preview(worker.cwd(existing),existing.files,name),offset);
  }
  check(start||body.assignment===undefined);
  if(start)worker.catalog=catalog(body.catalog);
  if(start||action==='resume'||action==='reject'||action==='message'&&['waiting','failed'].includes(existing.status))await beforeRun();
  signal.throwIfAborted();
  await worker.handle({id,action:'task.'+action,taskId,version,text,expires,...(start?{scope:'formal',assignment:body.assignment}:{})});
  return details(worker.snapshot().tasks.find(t=>t.id===target),offset);
}

export function primaryHandler({home,connection,signal,preparations,open=openWorker}){
  const owners=new Map();
  let tail=Promise.resolve(),pending=0;
  signal.addEventListener('abort',()=>void tail.then(()=>Promise.allSettled(
    [...owners.values()].map(({worker})=>worker.close()))),{once:true});
  return async function handle(message,send){
    const {requestId,sessionId,prompt,expiresAt}=message??{};
    const now=Date.now();
    if(signal.aborted||message?.type!=='RD_PRIMARY'||message.schemaVersion!==1||!uuid(requestId)||!uuid(sessionId)||
       !Number.isSafeInteger(expiresAt)||expiresAt<=now||expiresAt>now+90000||
       typeof prompt!=='string'||Buffer.byteLength(prompt)>512*1024)return;
    const frame=(status,text='')=>send({schemaVersion:1,type:'RD_CHAT_RESULT',requestId,sessionId,status,text});
    if(pending>=32)return frame('FAILED');
    pending++;
    // 串行化收据与落盘。模型执行在后台进行，状态查询和暂停无需等待模型返回。
    const run=tail.then(async()=>{
      signal.throwIfAborted();
      const body=JSON.parse(prompt);
      check(actions.has(body?.action)&&typeof body.ownerKey==='string'&&/^[a-f0-9]{64}$/.test(body.ownerKey));
      const partition=hash(JSON.stringify([connection.engineId,connection.workerKey,body.ownerKey]));
      if(!owners.has(partition))owners.set(partition,await open({home,connection,partition}));
      signal.throwIfAborted();
      check(Date.now()<expiresAt,'指令已过期');
      const state=owners.get(partition);
      const release=['start','resume','reject','message'].includes(body.action)?preparations?.primary():null;
      try{return await command(state,body,requestId,expiresAt,signal);}
      finally{
        if(release){
          const run=state.worker.active.get(body.taskId??requestId);
          if(run)run.done.then(release,release).catch(()=>{});
          else release();
        }
      }
    });
    tail=run.then(()=>{},()=>{}).finally(()=>pending--);
    await frame('STREAMING');
    const result=await run.catch(e=>({ok:false,error:reason(e)}));
    if(!signal.aborted&&Date.now()<expiresAt)await frame('DONE',length(result)<=12000?
      JSON.stringify(result):JSON.stringify({ok:false,error:'结果过长，请重新查询任务'}));
  };
}
