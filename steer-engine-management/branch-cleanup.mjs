// 只接受引擎下发的结构化操作。任务正文、工作目录和模型输出不能指定删除目标。
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {githubAccount,githubEnvironment} from './github-account.mjs';
import {git,remote,validate} from './development-github.mjs';
import {reclaimRounds} from './branch-rounds.mjs';
import {executeProposal,isProposal,validateProposal} from './branch-proposal.mjs';
export {executeProposal};

const run=promisify(execFile);
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha=/^[a-f0-9]{40}$/;
const expired=command=>Date.parse(command.expiresAt)<=Date.now();

async function query(path,filter,fields=[]){
  const args=['api','--hostname','github.com',path,'-X','GET','--jq',filter];
  for(const field of fields)args.push('-f',field);
  const {stdout}=await run('gh',args,{env:githubEnvironment(),cwd:process.env.HOME,timeout:15000,maxBuffer:131072});
  return JSON.parse(stdout);
}

async function inspect(r,expected){
  const name=r.ref.slice('refs/heads/'.length);
  const path='repos/'+r.path;
  const repo=await query(path,'{name:.full_name,default:.default_branch,archived}');
  if(repo.name?.toLowerCase()!==r.path.toLowerCase() || repo.archived!==false ||
     !repo.default || name===repo.default || name===r.branch || ['main','develop'].includes(name))return 'PROTECTED';
  const owner=repo.name.split('/')[0];
  const head='head='+owner+':'+name;
  // 检查作为来源和作为目标的未关闭申请，防止误删仍被其他人使用的分支。
  const pulls=fields=>query(path+'/pulls','length',['state=open','per_page=1',...fields]);
  if(await pulls([head])!==0 || await pulls(['base='+name])!==0)return 'BUSY';
  const closed=await query(path+'/pulls',
    '[.[] | {merged_at,source:.head.repo.full_name,target:.base.repo.full_name,head:.head.ref,base:.base.ref,sha:.head.sha}]',
    ['state=closed',head,'base='+r.branch,'per_page=100']);
  if(!closed.some(pr=>pr.merged_at && pr.source===repo.name && pr.target===repo.name &&
      pr.base===r.branch && pr.head===name && pr.sha===expected))return 'PENDING';
  const base=await remote({...r,ref:'refs/heads/'+r.branch});
  if(!base)return 'MOVED';
  // squash/rebase 无法证明原提交已进入基准历史时保留，不能凭标题或文件相似度删除。
  if(base!==expected){
    const comparison=await query(path+'/compare/'+expected+'...'+base+'?per_page=1',
      '{ancestor:.merge_base_commit.sha,behind:.behind_by}');
    if(comparison.ancestor!==expected || comparison.behind!==0)return 'UNMERGED';
  }
  const tip=await remote(r);
  if(!tip)return 'ABSENT';
  if(tip!==expected)return 'MOVED';
  const branch=await query(path+'/branches/'+encodeURIComponent(name),'{name,protected,sha:.commit.sha}');
  if(branch.name!==name || branch.protected!==false)return 'PROTECTED';
  if(branch.sha!==expected || await remote({...r,ref:'refs/heads/'+r.branch})!==base)return 'MOVED';
  return 'READY';
}

function validatePlan(command){
  const {payload:p,createdAt,expiresAt}=command;
  const start=Date.parse(createdAt),end=Date.parse(expiresAt);
  if(typeof p?.task!=='string'||!uuid.test(p.task)||typeof command.requestId!=='string'||!uuid.test(command.requestId)||command.operationId!==command.requestId||
     command.traceId!==command.operationId||!/^\d{1,19}$/.test(p.event)||p.version!==1||
     p.skill!=='@role/steer-branch-management'||p.finished!==true||
     !(start<=Date.now()+30000 && end>Date.now() && end>start && end-start<=600000))throw Error('无效清理任务');
  validate(p.repositories);
  if(!Array.isArray(p.heads)||p.heads.length!==p.repositories.length||
      p.heads.some(h=>typeof h!=='string'||!sha.test(h))||!Array.isArray(p.approved)||
      !['CHECK','DELETE'].includes(p.op)||p.approved.length!==p.repositories.length||
      p.approved.some(v=>typeof v!=='boolean')||(p.op==='DELETE')!==p.approved.some(Boolean))throw Error('授权范围不符');
  return p;
}

export async function executeCleanup(home,command,active=()=>false){
  const p=validatePlan(command);
  const pins=JSON.parse(await readFile(join(home,'steer-node','branch-pins',p.task+'.json'),'utf8'));
  const login=await githubAccount(home);
  if(!login||login.method!=='gh'||login.login!==p.login||pins.length!==p.repositories.length||
     p.repositories.some((r,i)=>pins[i].prefix!==r.kind+'/'+r.path || pins[i].branch!==r.branch)){
    throw Error('身份或仓库已变化');
  }
  const results=[];
  const temp=await mkdtemp(join(home,'steer-node','branch-check-'));
  try{
    await git({dir:temp,meta:temp},'init','--quiet','--template=');
    for(const [i,row] of p.repositories.entries()){
      const r={...row,dir:temp,meta:temp,ref:'refs/heads/steer/'+p.task+'/'+row.kind,
        url:'https://github.com/'+row.path+'.git',method:'gh'};
      try{
        if(expired(command)||active(p.task)){ results.push('BUSY'); continue; }
        const state=await inspect(r,p.heads[i]);
        if(state!=='READY'||!p.approved[i]){results.push(state);continue;}
        const current=await githubAccount(home);
        if(current?.method!=='gh'||current.login!==p.login||active(p.task)||expired(command))throw Error();
        // 远端锁定交付时的精确提交。检查完成后的外部推送也会令删除失败。
        await git(r,'push','--no-follow-tags','--force-with-lease='+r.ref+':'+p.heads[i],r.url,':'+r.ref);
        results.push(await remote(r)?'MOVED':'DELETED');
      }catch{results.push('ERROR');}
    }
  }finally{await rm(temp,{recursive:true,force:true});}
  let local='KEPT';
  if(p.op==='DELETE' && results.every(r=>['DELETED','ABSENT'].includes(r))&&!expired(command)&&!active(p.task)){
    local=await reclaimRounds(home,p,()=>!expired(command)&&!active(p.task)).catch(()=>'KEPT');
  }
  return {results,local};
}

// 每次核对和执行使用不同操作号。执行前先落盘，崩溃后仅返回待核对，避免再次删除重建的同名分支。
export function cleanupHandler(home,connection,active){
  const running=new Map();
  return async command=>{
    const {engineId,engineEpoch,requestId,payload}=command;
    if(command.type!=='BRANCH_CLEANUP'||command.schemaVersion!==1||command.tenant!=='steer'||
        engineId!==connection.engineId||payload?.workerKey!==connection.workerKey||!engineEpoch)return;
    const proposal=isProposal(payload.op);
    try{if(proposal)validateProposal(command);else validatePlan(command);}catch{return;}
    const key=JSON.stringify(payload);
    const prior=running.get(requestId);
    if(prior)return prior.key===key?prior.done:undefined;
    if(running.size>=2)return;
    const perform=async()=>{
      const reply={schemaVersion:1,type:'BRANCH_CLEANUP_RESULT',engineId,engineEpoch,requestId,
        workerKey:payload.workerKey,event:payload.event,task:payload.task,op:payload.op};
      if(proposal){
        try{return {...reply,...await executeProposal(home,command,active)};}
        catch{return {...reply,results:payload.repositories.map(()=>({state:'ERROR',number:0}))};}
      }
      const failed={...reply,results:payload.repositories.map(()=>'ERROR'),local:'KEPT'};
      try{
        if(payload.op==='CHECK')return {...reply,...await executeCleanup(home,command,active)};
        const path=join(home,'steer-node','cleanup-'+requestId);
        try{
          await writeFile(path,JSON.stringify(payload),{flag:'wx',mode:0o600});
        }catch(e){
          if(e.code!=='EEXIST'||await readFile(path,'utf8')!==JSON.stringify(payload))return failed;
          return JSON.parse(await readFile(path+'.receipt','utf8'));
        }
        const result={...reply,...await executeCleanup(home,command,active)};
        await writeFile(path+'.receipt',JSON.stringify(result),{flag:'wx',mode:0o600});
        return result;
      }catch{return failed;}
    };
    const done=perform().finally(()=>running.delete(requestId));
    running.set(requestId,{done,key});
    return done;
  };
}
