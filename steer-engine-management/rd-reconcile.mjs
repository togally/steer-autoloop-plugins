// 只允许在本轮普通开发中处理已逐仓核对的同路径内容冲突。平台指令或旧节点许可均不能来自工作区。
import {priorConflictFiles} from './rd-reconcile-reference.mjs';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {checkPriorPins,git,DeliveryError,validContinuations} from './development-github.mjs';

const approved=new WeakMap();
const deferred=new WeakSet();
const automatic=new WeakSet();
const fail=()=>{throw new DeliveryError('主线冲突与本轮核对范围、解决清单或复测依据不一致，未推送');};
const marker=/^(?:<{7}|>{7}|={7}|\|{7})/mu;

const allowed=(key,name)=>typeof name==='string'&&/^([a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.$-]+$/.test(name)&&
  (key===8?/\.java$/:/\.(?:[jt]sx?|css|vue)$/).test(name);

function eligible(scope){
  const i=scope.input,c=i.config;
  return scope.home&&scope.draftWorker&&i.quality&&i.handoff&&i.githubDelivery&&i.task===scope.task&&
    i.branchPolicy?.skill==='@role/steer-branch-management'&&i.authorizedAction===false&&!i.authorization&&
    !i.analysis&&!i.deliveryOnly&&!i.migration&&!i.alignment&&!i.kickoff&&!i.review&&!i.repair&&!i.rerunOf&&
    i.returnToReview==null&&!i.readOnly&&i.documentationDelivery==null&&i.codeDelivery===1&&
    (c.stepType||c.type)==='rd.develop'&&[8,24].includes(c.key);
}

export function checkAutoReconcile(scope){
  const i=scope.input,p=i.branchPolicy;
  if(p?.autoReconcile===undefined)return;
  if(p.autoReconcile!==true||!eligible(scope)||!Array.isArray(p.reconcile)||!p.reconcile.length||
      !p.branchTask||p.branchTask===i.task||!Array.isArray(p.continuations)||
      !p.reconcile.every(row=>i.repositories?.[row?.index]?.kind==='code'&&p.continuations[row.index]))fail();
}

export function autoReconcileHint(scope){
  if(!scope.input.branchPolicy?.autoReconcile)return '';
  if(scope.repos.some(r=>approved.has(r)))return '本轮由平台自动派发，直接修复上列合并冲突并回归双方场景。'+
    '只改列出的冲突文件及同仓配套测试，保留安全检查和测试断言，不重做其他功能。'+
    '完成时按 implemented 交回代码和实测依据，由平台继续审查，不能自行合入或代替验收。';
  const reason=scope.repos.some(r=>deferred.has(r))?'已核对的冲突不属于当前开发岗位，留给对应岗位。':
    '当前版本复核时已无待解决冲突。';
  return reason+'本轮只核对原件，不修改任何仓库，不要声称已经修复。'+
    '没有其他到期问题时 outcome 填 completed，evidence 的 JSON 中 implementation 填 notApplicable，'+
    'detail 说明实际核对结果。保留交接，在工作区根目录只交一份核对记录 txt。有未解决的本岗事项则如实填 blocked。';
}

function reviewPermit(scope,r,base,index){
  const i=scope.input,policy=i.branchPolicy,entries=policy.reconcile;
  if(entries===undefined)return;
  const {branchTask,continuations,heads}=policy;
  if(!Array.isArray(entries)||entries.length>i.repositories.length||
      !validContinuations(scope.task,branchTask,i.repositories,continuations)||
      new Set(entries.map(row=>row?.index)).size!==entries.length||
      entries.some(row=>!Number.isSafeInteger(row?.index)||row.index<0||row.index>=i.repositories.length||
        !Number.isSafeInteger(row.number)||row.number<=0||Object.keys(row).length!==3||
        i.repositories[row.index].kind!=='code'||!continuations?.[row.index]||
        row.head!==continuations[row.index].head))fail();
  const entry=entries.find(row=>row.index===index);
  if(!entry)return;
  const source=continuations[index];
  if(typeof scope.draftWorker?.checkBranchWrite!=='function'||!scope.githubLogin||
      i.githubDelivery!==true||i.quality?.version!==1||i.inquiry||scope.inquiry||i.codeReview||
      r.method!=='gh'||r.url!=='https://github.com/'+r.path+'.git'||r.branch!=='develop'||
      r.ref!=='refs/heads/steer/'+source.branchTask+'/code'||r.before!==entry.head||
      heads!==undefined&&heads?.[index]?.[1]!==entry.head)fail();
  // 首派可以没有 heads。只认原任务对应仓位和版本，从不以新批次的 pin 代替原件。
  const pins=checkPriorPins(scope,continuations);
  return {task:i.task,event:scope.event,key:i.config.key,repo:r.path,branchTask,base,head:entry.head,
    index,number:entry.number,source:source.branchTask,origin:pins.get(source.branchTask)[index].head,
    auto:policy.autoReconcile===true};
}

async function permit(scope,r,base){
  const i=scope.input,c=i.config;
  if(!eligible(scope)||r.kind!=='code'||!r.remote||r.remote!==r.before)return;
  const index=scope.repos.includes(r)?scope.repos.indexOf(r):scope.repos.length;
  // 有新分支身份的普通意见不会借用旧节点许可。后端没有下发 reconcile 时按普通开发处理。
  if(i.branchPolicy.reconcile!==undefined||i.branchPolicy.continuations!==undefined||
     i.branchPolicy.branchTask!==undefined&&i.branchPolicy.branchTask!==i.task)
    return reviewPermit(scope,r,base,index);
  if(r.before===base||r.before!==i.branchPolicy.heads?.[index]?.[1])return;
  // 各岗位独立核对，自动移交时不能以另一仓的许可覆盖尚未完成的推送。
  const dir=join(scope.home,'steer-node','reconcile');
  let path=join(dir,i.task+'.'+c.key+'.json');
  let stat;
  try { stat=await lstat(path); }
  catch(error){
    if(error.code!=='ENOENT')return;
    path=join(dir,i.task+'.json');
    stat=await lstat(path).catch(()=>null);
  }
  if(!stat||!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid()||(stat.mode&0o077)||
      stat.size>4096||await realpath(path)!==path)return;
  const p=JSON.parse(await readFile(path,'utf8').catch(()=>'null'));
  if(p?.task!==i.task||p.repo!==r.path||p.branch!==r.branch||p.key!==c.key||p.head!==r.before||
      p.base!==base||!Number.isSafeInteger(p.until)||p.until<=Date.now()||p.until>Date.now()+86400000||
      !Array.isArray(p.paths)||!p.paths.length||p.paths.length>8||new Set(p.paths).size!==p.paths.length)return;
  if(p.paths.every(name=>allowed(p.key,name)))return {head:p.head,base:p.base,key:p.key,until:p.until,paths:p.paths};
}

export async function prepareReconcile(scope,r,baseRef,base){
  if(scope.input.branchPolicy?.autoReconcile===true)automatic.add(r);
  const p=await permit(scope,r,base);
  if(!p)return;
  const review=p.number?JSON.stringify(p):null;
  if(review)await scope.draftWorker.checkBranchWrite();
  const shallow=await git(r,'rev-parse','--is-shallow-repository');
  await git(r,'fetch','--no-tags','--no-recurse-submodules',...(shallow==='true'?['--unshallow']:[]),r.url,baseRef,r.ref);
  let source=r.before;
  if(p.number){
    if(await git(r,'merge-base','--all',p.origin,p.head)!==p.origin)fail();
    const {reviewSource}=await import('./branch-proposal.mjs');
    source=await reviewSource({...r,base,baseRef},p.number);
  }
  const raw=await git(r,'merge-tree','--write-tree','--no-messages','-z',source,base);
  const [tree,...records]=raw.split('\0');
  if(!/^[0-9a-f]{40}$/.test(tree)||records.pop()!==''||records.length>24)fail();
  // 开工前冲突已消失时不制作合并提交，仍走普通开发和评审路径。
  if(p.number&&!records.length)return;
  const stages=new Map();
  for(const row of records){
    const match=/^100644 ([a-f0-9]{40}) ([123])\t(.+)$/.exec(row);
    if(!match)fail();
    if(!stages.has(match[3]))stages.set(match[3],new Map());
    if(stages.get(match[3]).has(match[2]))fail();
    stages.get(match[3]).set(match[2],match[1]);
  }
  if(stages.size*3!==records.length)fail();
  if(p.number){
    p.paths=[...stages.keys()];
    if(p.paths.every(name=>allowed(p.key===8?24:8,name))){deferred.add(r);return;}
    if(!p.paths.every(name=>allowed(p.key,name)))fail();
  }else if(stages.size!==p.paths.length||!p.paths.every(name=>stages.has(name)))fail();
  const ancestor=await git(r,'merge-base','--all',source,p.base);
  if(!/^[a-f0-9]{40}$/.test(ancestor))fail();
  for(const [name,ids] of stages){
    for(const [n,ref] of [['1',ancestor],['2',source],['3',p.base]]){
      if(await git(r,'rev-parse','--verify',ref+':'+name)!==ids.get(n))fail();
    }
    // 专用提审候选可能已带有第一次合入的修改。原样换回更早的任务文件也会丢失这些修改。
    if(source!==p.head){
      const entry=await git(r,'ls-tree','-z',p.head,'--',name);
      if(entry){
        const original=/^100644 blob ([a-f0-9]{40})\t/.exec(entry);
        if(!original)fail();
        ids.set('task',original[1]);
      }
    }
    const body=await git(r,'cat-file','blob',tree+':'+name);
    if(!marker.test(body)||body.includes('\0')||body.includes('�'))fail();
  }
  r.tree=tree;
  r.base=base;
  r.baseRef=baseRef;
  approved.set(r,{p,source,tree,stages,review,java:false});
}

// 仅在所有仓库均已检出并核实之后关联上轮参考件，避免部分版本匹配就读到历史文件。
export async function appendConflictDraft(scope){
  for(const r of scope.repos||[]){
    const permit=approved.get(r)?.p;
    if(!permit)continue;
    const draft=await priorConflictFiles(scope,r,permit.paths);
    if(draft)scope.inputs.push(draft);
  }
}

export function reconcileHint(r){
  const item=approved.get(r);
  if(!item)return '';
  return '当前任务分支已由节点预合并主线，存在待解决的代码冲突。目录 '+r.prefix+'，文件 '+item.p.paths.join('、')+
    '。标记左边是本任务，右边是最新主线。保留双方功能与现有安全、权限、审批和错误处理。逐处解决冲突并回归两边的用例。'+
    '清单须包含每个冲突文件，不能原样选择一边。无需列出主线自动合入的无冲突改动。无法解决时如实受阻。';
}

// 制备提交后经过打包或重试，实际推送前仍需同一有效许可。
export async function checkPermit(scope,r,proposal){
  const item=approved.get(r);
  if(!item)return;
  const current=await permit(scope,r,r.base);
  if(item.review){
    if(!current||JSON.stringify(current)!==item.review)fail();
    const {reviewSource}=await import('./branch-proposal.mjs');
    if(await reviewSource(r,current.number,proposal)!==item.source)fail();
    return;
  }
  if(!current||current.until!==item.p.until||JSON.stringify(current.paths)!==JSON.stringify(item.p.paths))fail();
}

export function verifiedReconcile(r,passed){
  const item=approved.get(r);
  if(item)item.java=passed;
}

// 只约束自动派发的冲突轮次。以实际索引对照核验树，不把随主线带来的其他文件算作模型改动。
async function checkAutoFiles(r,permit){
  const changed=(await git(r,'diff-index','--cached','--name-only','--no-renames','-z',r.tree||r.before,'--'))
    .split('\0').filter(Boolean);
  for(const path of changed){
    if(!permit?.auto)fail();
    if(permit.paths.includes(path))continue;
    const test=permit.key===8?/(?:^|\/)src\/test\/java\/.+\.java$/:
      /(?:\.spec|\.test|(?:^|\/)__tests__\/.+)\.[jt]sx?$/;
    if(!test.test(path))throw new DeliveryError(r.path+' · 自动返工只可修改本轮冲突文件和配套测试，未推送');
  }
}

export async function requireReconciled(r,files){
  if(deferred.has(r)&&await git(r,'diff-index','--cached','--name-only','-z',r.before,'--'))
    throw new DeliveryError(r.path+' · 这个仓库的冲突须由对应开发岗位解决，本轮未推送');
  const item=approved.get(r);
  if(automatic.has(r))await checkAutoFiles(r,item?.p);
  if(!item)return;
  const {p,tree,stages}=item;
  if(r.tree!==tree||r.before!==p.head||r.base!==p.base||(!p.number&&p.until<=Date.now())||p.key===8&&!item.java)fail();
  for(const [path,ids] of stages){
    const rows=files.filter(f=>f.name===r.prefix+'/'+path);
    if(rows.length!==1||rows[0].binary||!rows[0].content?.trim()||marker.test(rows[0].content))fail();
    const staged=await git(r,'rev-parse','--verify',':'+path);
    if([...ids.values()].includes(staged)||staged===await git(r,'rev-parse','--verify',tree+':'+path))fail();
  }
}
