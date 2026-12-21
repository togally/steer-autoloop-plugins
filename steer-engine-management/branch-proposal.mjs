// 单独的提审处理器。与清理共用传输信封，绝不接收删除许可，也不改写原任务分支。
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {githubAccount,githubEnvironment} from './github-account.mjs';
import {checkedPins,git,validate,validContinuations,DeliveryError} from './development-github.mjs';
import {verifyMergedFollowup} from './merged-followup.mjs';

const run=promisify(execFile);
const valid=(v,r)=>typeof v==='string'&&r.test(v);
const uuid=v=>valid(v,/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
const sha=v=>valid(v,/^[a-f0-9]{40}$/);
const number=v=>Number.isSafeInteger(v)&&v>0;
const check=ok=>{if(!ok)throw Error('提审材料或远端版本不匹配');};
const only=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&
  Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const result=(state,number=0)=>({state,number});
export const isProposal=op=>op==='PROPOSE'||op==='INSPECT';
export function validateProposal(command){
  const {payload:p,createdAt,expiresAt,operationId}=command;
  const start=Date.parse(createdAt),end=Date.parse(expiresAt);
  check(command.type==='BRANCH_CLEANUP'&&command.schemaVersion===1&&command.tenant==='steer'&&
    valid(command.engineId,/^[1-9]\d{0,18}$/)&&typeof command.engineEpoch==='string'&&command.engineEpoch&&
    uuid(operationId)&&operationId===command.requestId&&operationId===command.traceId&&
    typeof createdAt==='string'&&typeof expiresAt==='string'&&start<=Date.now()+30000&&end>Date.now()&&
    end>start&&end-start<=600000&&only(p,['op','version','skill','task','branchTask','event','workerKey',
      'login','finished','repositories','heads',...(p?.continuations===undefined?[]:['continuations'])])&&
    isProposal(p.op)&&p.version===1&&p.finished===true&&
    p.skill==='@role/steer-branch-management'&&uuid(p.task)&&uuid(p.branchTask)&&
    valid(p.event,/^[1-9]\d{0,18}$/)&&valid(p.workerKey,/^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,159}$/)&&
    valid(p.login,/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/));
  validate(p.repositories);
  check(p.repositories.every(r=>only(r,['path','kind','branch'])&&!r.branch.startsWith('steer/')&&
    (p.branchTask===p.task||r.branch==='develop'))&&Array.isArray(p.heads)&&
    p.heads.length===p.repositories.length&&p.heads.every(sha)&&
    validContinuations(p.task,p.branchTask,p.repositories,p.continuations));
  return p;
}

export function validProposalResults(items){
  return Array.isArray(items)&&items.length>0&&items.length<=32&&items.every(r=>
    only(r,['state','number','mergedHead','mergeCommit'])?
      r.state==='MERGED'&&number(r.number)&&sha(r.mergedHead)&&sha(r.mergeCommit)&&r.mergedHead!==r.mergeCommit:
    only(r,['state','number'])&&
    (['OPEN','DRAFT','CLOSED','MERGED'].includes(r.state)?number(r.number):
      r.state==='CONFLICT'?r.number===0||number(r.number):
      ['UNCHANGED','MISSING','MOVED','ERROR','NO_DEVELOP'].includes(r.state)&&r.number===0));
}

function pinsFor(home,p){
  const pins=checkedPins(home,p.branchTask);
  check(Array.isArray(pins)&&pins.length===p.repositories.length&&p.repositories.every((r,n)=>{
    const pin=pins[n],continued=p.continuations?.[n];
    return pin?.prefix===r.kind+'/'+r.path&&pin.branch===r.branch&&sha(pin.head)&&
      pin.branchTask===continued?.branchTask&&pin.fromHead===continued?.head&&
      pin.task===(p.task===p.branchTask?undefined:p.task);
  }));
  return pins;
}

// 始终核验本仓的完整来源及目标。状态查询不向执行器转发正文、账号信息或命令错误。
async function api(repo,path,jq,fields=[],method='GET'){
  const args=['api','--hostname','github.com','repos/'+repo.path+'/pulls'+path,'-X',method,'--jq',jq];
  for(const v of fields)args.push('-f',v);
  if(method==='POST')args.push('-F','draft=false');
  const {stdout}=await run('gh',args,{env:githubEnvironment(),cwd:process.env.HOME,timeout:30000,maxBuffer:131072});
  return JSON.parse(stdout);
}
const projection='{number,state,draft,merged_at,merge_commit_sha,source:.head.repo.full_name,target:.base.repo.full_name,'+
  'head:.head.ref,base:.base.ref,sha:.head.sha,baseSha:.base.sha,mergeable}';
function matches(repo,pr,name){
  return number(pr?.number)&&['open','closed'].includes(pr.state)&&typeof pr.draft==='boolean'&&
    pr.source?.toLowerCase()===repo.path.toLowerCase()&&pr.target?.toLowerCase()===repo.path.toLowerCase()&&
    pr.head===name&&pr.base==='develop'&&sha(pr.sha)&&sha(pr.baseSha)&&
    (pr.merged_at===null||pr.state==='closed'&&typeof pr.merged_at==='string'&&
      Number.isFinite(Date.parse(pr.merged_at))&&sha(pr.merge_commit_sha));
}
async function history(r,ref){
  const name=ref.slice(11);
  const found=[];
  for(let page=1;page<=3;page++){
    const rows=await api(r,'','[.[] | '+projection+']',
      ['state=all','head='+r.path.split('/')[0]+':'+name,'base=develop','per_page=100','page='+page]);
    check(Array.isArray(rows)&&rows.length<=100&&rows.every(pr=>matches(r,pr,name)));
    found.push(...rows);
    if(rows.length<100)return found;
  }
  throw Error('合并申请历史过多，未提交');
}

async function openProposal(r){
  const direct=await history(r,r.ref);
  const alternate=r.kind==='code'?await history(r,r.ref+'-review'):[];
  const same=direct.filter(pr=>pr.state==='open'||pr.sha===r.before);
  check(same.length+alternate.length===1);
  const open=same[0]||alternate[0];
  check(open.state==='open'&&(!same.length||open.sha===r.before));
  return open;
}

// 续用原分支仅允许在申请仍开放时追加本轮提交。强制租约只防止误补建已删除分支，不能回退历史。
export async function checkContinuation(r){
  try{
    check(r.method==='gh'&&r.remote===r.before&&sha(r.remote)&&sha(r.after)&&
      await git(r,'rev-parse',r.after+'^1')===r.remote);
    return await openProposal(r);
  }catch{throw new DeliveryError(r.path+' · 续用分支的原申请已合并、关闭或版本不符，未推送');}
}

// 返工只认平台指向的唯一开放申请。候选分支也必须能由原任务提交和历史 develop 逐轮复演。
export async function reviewSource(r,expected,proposal){
  try{
    check(r.method==='gh'&&r.baseRef==='refs/heads/develop'&&number(expected));
    const pr=proposal||await openProposal(r);
    const ref='refs/heads/'+pr.head;
    check(pr.number===expected&&(ref===r.ref||ref===r.ref+'-review'));
    const detail=await api(r,'/'+expected,projection);
    check(matches(r,detail,pr.head)&&detail.state==='open'&&detail.number===expected&&
      !detail.draft&&detail.sha===pr.sha);
    if(ref===r.ref)check(detail.sha===r.before);
    else{
      const {verifyProposalHead}=await import('./proposal-conflict.mjs');
      await fetch(r,[[ref,detail.sha]]);
      check(await verifyProposalHead(r,detail.sha));
    }
    // GitHub 可能暂时展示创建申请时的基线。只能接受已确认的快进，用当前 develop 重算冲突。
    if(detail.baseSha!==r.base)check(await git(r,'merge-base','--all',detail.baseSha,r.base)===detail.baseSha);
    const current=await tips(r);
    check(current.get(r.ref)===r.before&&current.get(ref)===detail.sha&&current.get(r.baseRef)===r.base);
    return detail.sha;
  }catch{throw new DeliveryError(r.path+' · 原合并申请、来源分支或 develop 版本已变化，未推送');}
}

async function tips(r){
  const refs=[...new Set([r.ref,r.ref+'-review',r.baseRef,'refs/heads/'+r.branch])];
  const map=new Map();
  const output=await git(r,'ls-remote','--refs',r.url,...refs);
  for(const line of output.split('\n').filter(Boolean)){
    const [hash,name,...rest]=line.split('\t');
    check(!rest.length&&sha(hash)&&refs.includes(name)&&!map.has(name));
    map.set(name,hash);
  }
  return map;
}

// 使用隔离的完整对象库，不写工作树。对照远端固定版本，检出期间变更立即停止。
async function fetch(r,refs){
  const list=[...new Map(refs)];
  check(list.every(([ref,head])=>ref.startsWith('refs/')&&sha(head)));
  await git(r,'fetch','--no-tags','--no-recurse-submodules',r.url,...list.map(([ref],n)=>'+'+ref+':refs/steer-check/'+n));
  check(await git(r,'rev-parse','--is-shallow-repository')==='false');
  for(const [n,[,head]] of list.entries())
    check(await git(r,'rev-parse','--verify','refs/steer-check/'+n+'^{commit}')===head);
}

// 当前有冲突时 GitHub 可能已经移除旧的预合并引用。缺少该引用只能确认冲突，不能判为通过。
async function checkMerge(r,value,ref){
  const advanced=value.baseSha!==r.base,refs=[[ref,value.sha],[r.baseRef,r.base]];
  let previewHead;
  if(advanced){
    const preview='refs/pull/'+value.number+'/merge';
    const named=await git(r,'ls-remote','--refs',r.url,preview);
    if(named){
      // 冲突时接口可能已清空合并结果，但 Git 仍保留上次的预合并。只核实其父链，不把它当成通过。
      previewHead=named.split('\t')[0];
      if(!sha(previewHead)||named!==previewHead+'\t'+preview||
         (value.merge_commit_sha!==previewHead&&!(value.merge_commit_sha===null&&
           (value.mergeable===false||value.mergeable===null))))return result('MOVED');
      refs.push([preview,previewHead]);
    }else if(value.mergeable!==false&&value.mergeable!==null||
             value.merge_commit_sha!==null&&!sha(value.merge_commit_sha))return result('MOVED');
  }
  await fetch(r,refs);
  if(advanced&&await git(r,'merge-base','--all',value.baseSha,r.base)!==value.baseSha)return result('MOVED');
  // GitHub 的申请记录可能仍指向旧基准，预合并却已经刷新到新的 develop。
  // 只接受这两个基准，当前预合并还须与本地实际合并树一致。
  const parents=previewHead&&await git(r,'show','-s','--format=%P',previewHead);
  const current=parents===r.base+' '+value.sha;
  if(previewHead&&!current&&parents!==value.baseSha+' '+value.sha)return result('MOVED');
  const change=await mergedTree({...r,before:value.sha},r.base,current?previewHead:undefined);
  if(change==='MOVED')return result('MOVED');
  const latest=await tips(r);
  if(latest.get(ref)!==value.sha||latest.get(r.baseRef)!==r.base||
      latest.get(r.ref)!==r.before||change==='UNCHANGED')return result('MOVED');
  if(change==='CONFLICT'){
    const latestPr=await api(r,'/'+value.number,projection);
    if(!matches(r,latestPr,ref.slice(11))||latestPr.number!==value.number||latestPr.state!=='open'||
        latestPr.draft||latestPr.sha!==value.sha||![value.baseSha,r.base].includes(latestPr.baseSha))return result('MOVED');
    return result('CONFLICT',value.number);
  }
  return previewHead&&previewHead===value.merge_commit_sha&&value.mergeable===true?result('OPEN',value.number):result('MOVED');
}

async function status(r,pr,ref,firstConflict){
  if(pr.state==='closed'){
    if(!pr.merged_at)return result('CLOSED',pr.number);
    // 分支合并后可能被删，squash 和 rebase 也不一定保留原提交。只认 GitHub 回读的合入提交与 develop 的祖先关系。
    check(await git(r,'merge-base',pr.merge_commit_sha,r.base)===pr.merge_commit_sha);
    return result('MERGED',pr.number);
  }
  for(let n=0;n<3;n++){
    if(n)await delay(750);
    const value=await api(r,'/'+pr.number,projection);
    check(matches(r,value,ref.slice(11))&&value.number===pr.number);
    if(value.sha!==pr.sha||value.state!=='open')return result('MOVED');
    if(value.draft)return result('DRAFT',pr.number);
    if(value.mergeable!==null&&typeof value.mergeable!=='boolean')return result('ERROR');
    if(value.baseSha!==r.base||firstConflict||value.mergeable===false||value.mergeable===null&&n===2)
      return checkMerge(r,value,ref);
    if(value.mergeable===true)return result('OPEN',pr.number);
  }
  return result('ERROR');
}

// 仅用于 INSPECT 的唯一已合并申请。追加提交只补充合入证据，不能修改冻结版本或取得续写许可。
async function inspectMerged(r,refs,pr,review){
  const ref=review?r.ref+'-review':r.ref;
  const head=refs.get(ref);
  const mergedHead=pr.sha,mergeCommit=pr.merge_commit_sha;
  if(pr.draft||head&&head!==mergedHead)return result('MOVED');
  // 专用候选已为原版复验拉取过。普通分支被删除时只能读取该 PR 的固定引用。
  if(!review)await fetch(r,[[r.baseRef,r.base],[head?ref:'refs/pull/'+pr.number+'/head',mergedHead]]);
  if(!await verifyMergedFollowup(r,{mergedHead,mergeCommit,review}))return result('MOVED');
  const detail=await api(r,'/'+pr.number,projection);
  const current=await tips(r);
  if(!matches(r,detail,pr.head)||detail.number!==pr.number||detail.draft||!detail.merged_at||
      detail.sha!==mergedHead||detail.merge_commit_sha!==mergeCommit||current.get(r.baseRef)!==r.base||
      current.get(ref)!==head||current.get(r.ref)!==refs.get(r.ref))return result('MOVED');
  return {...result('MERGED',pr.number),mergedHead,mergeCommit};
}

async function sameVersion(r,refs,update,firstConflict=false,inspect=false){
  const direct=await history(r,r.ref);
  const same=direct.filter(v=>v.sha===r.before);
  if(direct.some(v=>v.state==='open'&&v.sha!==r.before))return result('MOVED');
  // 原 PR 和专用缩进分支不能有两个开放版本。关闭且不属本版的原分支历史不影响新版本。
  const alt=r.ref+'-review';
  const review=r.kind==='code'?await history(r,alt):[];
  if(inspect&&!same.length&&!review.length&&direct.some(pr=>pr.merged_at))
    return direct.length===1?inspectMerged(r,refs,direct[0],false):result('CONFLICT');
  if(inspect&&refs.has(r.ref)&&refs.get(r.ref)!==r.before)return result('MOVED');
  if(!same.length&&!review.length)return;
  if(same.length+review.length!==1)return result('CONFLICT');
  const pr=same[0]||review[0],ref=same.length?r.ref:alt;
  const head=refs.get(ref);
  if(head&&head!==pr.sha)return result('MOVED');
  if(!head&&pr.state==='open')return result('MISSING');
  const needed=[[r.baseRef,r.base]];
  if(ref===alt)needed.push([head?ref:'refs/pull/'+pr.number+'/head',pr.sha]);
  if(ref===alt&&update&&pr.state==='open')needed.push([r.ref,r.before]);
  if(ref===alt||pr.merged_at)await fetch(r,needed);
  if(ref===alt){
    const {verifyProposalHead,updateProposalConflict}=await import('./proposal-conflict.mjs');
    if(!await verifyProposalHead(r,pr.sha)){
      if(inspect&&pr.merged_at&&!direct.length)return inspectMerged(r,refs,pr,true);
      if(!update||pr.state!=='open'||pr.draft||!updateProposalConflict)return result('MOVED');
      const next=await updateProposalConflict(r,update.command,pr.sha,update.checkActive);
      if(!next)return result('MOVED');
      const current=await tips(r);
      if(next.ref!==ref||current.get(ref)!==next.head||current.get(r.baseRef)!==r.base||
          current.get(r.ref)!==r.before)return result('MOVED');
      const after=await sameVersion(r,current);
      return after?.number===pr.number?after:result('MOVED');
    }
  }
  return status(r,pr,ref,firstConflict);
}

async function mergedTree(r,base,preview){
  const output=await git(r,'merge-tree','--write-tree','--no-messages','-z',base,r.before);
  const [tree,...records]=output.split('\0');
  check(sha(tree)&&records.pop()==='');
  if(records.length)return 'CONFLICT';
  if(preview&&tree!==await git(r,'rev-parse',preview+'^{tree}'))return 'MOVED';
  return tree===await git(r,'rev-parse',base+'^{tree}')?'UNCHANGED':'CHANGED';
}

async function processRepo(r,index,command,active,allowCreate){
  const p=command.payload;
  const checkActive=async()=>{
    const account=await githubAccount(r.home);
    check(account?.method==='gh'&&account.login===p.login&&Date.parse(command.expiresAt)>Date.now()&&
      !active(p.task)&&!active(p.branchTask));
  };
  const refs=await tips(r);
  r.base=refs.get(r.baseRef);
  const source='refs/heads/'+r.branch;
  const original=refs.get(source);
  const tip=refs.get(r.ref);
  const inspect=p.op==='INSPECT';
  if(tip&&tip!==r.before&&(!inspect||!r.base))return result('MOVED');
  if(r.base){
    const known=await sameVersion(r,refs,allowCreate&&tip&&{command,checkActive},false,inspect);
    if(known)return known;
  }
  if(!tip)return result('MISSING');
  if(!original)return result(r.base?'MISSING':'NO_DEVELOP');
  const needed=[[r.ref,r.before],[source,original]];
  if(r.base)needed.push([r.baseRef,r.base]);
  await fetch(r,needed);
  // 原任务可能从 main 开始，亦可能仅合入了新主线。即便提交号不同也不能错提主线或空变更。
  if(original!==r.base&&await mergedTree(r,original)==='UNCHANGED')return result('UNCHANGED');
  if(!r.base)return result('NO_DEVELOP');
  const change=await mergedTree(r,r.base);
  if(change==='UNCHANGED')return result(change);
  if(!allowCreate)return result(change==='CONFLICT'?'CONFLICT':'MISSING');
  let ref=r.ref,head=r.before;
  if(change==='CONFLICT'&&r.kind==='code'){
    const {prepareProposalConflict,verifyProposalHead}=await import('./proposal-conflict.mjs');
    const prepared=await prepareProposalConflict(r,{command,index,active,checkActive});
    if(!prepared)return result('MOVED');
    if(!prepared.unresolved){
      check(prepared.ref===r.ref+'-review'&&await verifyProposalHead(r,prepared.head));
      ({ref,head}=prepared);
      if(await git(r,'rev-parse',head+'^{tree}')===await git(r,'rev-parse',r.base+'^{tree}'))return result('UNCHANGED');
    }
  }
  const firstConflict=change==='CONFLICT'&&ref===r.ref;
  const fresh=await tips(r);
  if(fresh.get(r.ref)!==r.before||fresh.get(r.baseRef)!==r.base||fresh.get(ref)!==head||
      fresh.get(source)!==original||firstConflict&&fresh.has(r.ref+'-review'))return result('MOVED');
  if(firstConflict){
    // 检出与冲突核对期间若已出现申请，沿用既有状态。不会因业务冲突重开已关闭的申请。
    const existing=await sameVersion(r,fresh,undefined,true);
    if(existing)return existing;
  }
  await checkActive();
  // 创建失败可能是成功后的断线。任何情况都只读回一次，不能以返回编号代替远端核实。
  const created=await api(r,'','.number',['head='+ref.slice(11),'base=develop',
    'title=Steer '+p.task+' '+r.kind,'body='+(firstConflict?'当前与 develop 存在冲突，待修复并重新评审。':
      '已完成研发流程，提交 develop 验收。')+'原版本 '+r.before],'POST').catch(()=>null);
  const current=await tips(r);
  if(current.get(r.baseRef)!==r.base||current.get(r.ref)!==r.before||current.get(ref)!==head)return result('MOVED');
  const after=await sameVersion(r,current,undefined,firstConflict);
  check(after&&number(after.number)&&(created===null||after.number===created));
  return after;
}

// 领取操作号只约束写操作。读取失败不能重发 POST，下一轮状态查询可以核对远端已经发生的操作。
export async function executeProposal(home,command,active=()=>false){
  const p=validateProposal(command);
  pinsFor(home,p);
  const identity=await githubAccount(home);
  check(identity?.method==='gh'&&identity.login===p.login);
  let allowCreate=p.op==='PROPOSE';
  if(allowCreate){
    const path=join(home,'steer-node','propose-'+command.operationId);
    const text=JSON.stringify(p);
    try{await writeFile(path,text,{flag:'wx',mode:0o600});}
    catch(e){
      check(e.code==='EEXIST'&&await readFile(path,'utf8')===text);
      allowCreate=false;
    }
  }
  const results=[];
  for(const [index,row] of p.repositories.entries()){
    let dir;
    try{
      check(Date.parse(command.expiresAt)>Date.now()&&!active(p.task)&&!active(p.branchTask));
      dir=await mkdtemp(join(home,'steer-node','proposal-'));
      const r={...row,meta:dir,home,method:'gh',url:'https://github.com/'+row.path+'.git',
        ref:'refs/heads/steer/'+(p.continuations?.[index]?.branchTask??p.branchTask)+'/'+row.kind,
        baseRef:'refs/heads/develop',before:p.heads[index]};
      await git(r,'init','--bare','--quiet','--template=');
      results.push(await processRepo(r,index,command,active,allowCreate));
    }catch{results.push(result('ERROR'));}
    finally{if(dir)await rm(dir,{recursive:true,force:true});}
  }
  return {results};
}
