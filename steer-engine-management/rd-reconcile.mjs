// 只允许在本轮普通开发中处理已逐仓核对的同路径内容冲突。许可位于工作区外，模型不能指定版本。
import {priorConflictFiles} from './rd-reconcile-reference.mjs';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {git,DeliveryError} from './development-github.mjs';

const approved=new WeakMap();
const fail=()=>{throw new DeliveryError('主线冲突与本轮核对范围、解决清单或复测依据不一致，未推送');};
const marker=/^(?:<{7}|>{7}|={7}|\|{7})/mu;

async function permit(scope,r,base){
  const i=scope.input,c=i.config;
  if(!scope.home||!scope.draftWorker||!i.quality||!i.handoff||!i.githubDelivery||i.task!==scope.task||
      i.branchPolicy?.skill!=='@role/steer-branch-management'||i.authorizedAction!==false||i.authorization||
      i.analysis||i.deliveryOnly||i.migration||i.alignment||i.kickoff||i.review||i.repair||i.rerunOf||
      i.returnToReview!=null||i.readOnly||i.documentationDelivery!=null||i.codeDelivery!==1||
      (c?.stepType||c?.type)!=='rd.develop'||![8,24].includes(c.key)||r.kind!=='code'||!r.remote||
      r.remote!==r.before||r.before===base||r.before!==i.branchPolicy.heads?.[scope.repos.includes(r)?scope.repos.indexOf(r):scope.repos.length]?.[1])return;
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
  for(const name of p.paths){
    if(typeof name!=='string'||!/^([a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.$-]+$/.test(name)||
        !(p.key===8?/\.java$/:/\.(?:[jt]sx?|css|vue)$/).test(name))return;
  }
  return p;
}

export async function prepareReconcile(scope,r,baseRef,base){
  const p=await permit(scope,r,base);
  if(!p)return;
  const shallow=await git(r,'rev-parse','--is-shallow-repository');
  await git(r,'fetch','--no-tags','--no-recurse-submodules',...(shallow==='true'?['--unshallow']:[]),r.url,baseRef,r.ref);
  const raw=await git(r,'merge-tree','--write-tree','--no-messages','-z',r.before,base);
  const [tree,...records]=raw.split('\0');
  if(!/^[0-9a-f]{40}$/.test(tree)||records.pop()!==''||records.length!==3*p.paths.length)fail();
  const stages=new Map(p.paths.map(path=>[path,new Map()]));
  for(const row of records){
    const match=/^100644 ([a-f0-9]{40}) ([123])\t(.+)$/.exec(row);
    if(!match||!stages.has(match[3])||stages.get(match[3]).has(match[2]))fail();
    stages.get(match[3]).set(match[2],match[1]);
  }
  const ancestor=await git(r,'merge-base','--all',p.head,p.base);
  if(!/^[a-f0-9]{40}$/.test(ancestor))fail();
  for(const [name,ids] of stages){
    for(const [n,ref] of [['1',ancestor],['2',p.head],['3',p.base]]){
      if(await git(r,'rev-parse','--verify',ref+':'+name)!==ids.get(n))fail();
    }
    const body=await git(r,'cat-file','blob',tree+':'+name);
    if(!marker.test(body)||body.includes('\0')||body.includes('�'))fail();
  }
  r.tree=tree;
  r.base=base;
  r.baseRef=baseRef;
  approved.set(r,{p,tree,stages,java:false});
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
export async function checkPermit(scope,r){
  const item=approved.get(r);
  if(!item)return;
  const current=await permit(scope,r,r.base);
  if(!current||current.until!==item.p.until||JSON.stringify(current.paths)!==JSON.stringify(item.p.paths))fail();
}

export function verifiedReconcile(r,passed){
  const item=approved.get(r);
  if(item)item.java=passed;
}

export async function requireReconciled(r,files){
  const item=approved.get(r);
  if(!item)return;
  const {p,tree,stages}=item;
  if(r.tree!==tree||r.before!==p.head||r.base!==p.base||p.until<=Date.now()||p.key===8&&!item.java)fail();
  for(const [path,ids] of stages){
    const rows=files.filter(f=>f.name===r.prefix+'/'+path);
    if(rows.length!==1||rows[0].binary||!rows[0].content?.trim()||marker.test(rows[0].content))fail();
    const staged=await git(r,'rev-parse','--verify',':'+path);
    if([...ids.values()].includes(staged)||staged===await git(r,'rev-parse','--verify',tree+':'+path))fail();
  }
}
