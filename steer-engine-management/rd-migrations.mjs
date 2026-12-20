// 只检查约定的 Flyway 目录。基准来自协调器检出的远端分支，不接受工作区指定的路径或提交。
import {git,DeliveryError} from './development-github.mjs';
import {migrationPeers} from './rd-migration-peers.mjs';

const locations=['src/main/resources/steer-migration','src/main/resources/db/migration'];
function version(name){
  const parts=/^V(\d{1,12}(?:[._]\d{1,12}){0,7})__.+\.sql$/.exec(name);
  if(!parts)return;
  const numbers=parts[1].split(/[._]/).map(Number);
  while(numbers.length>1&&numbers.at(-1)===0)numbers.pop();
  return numbers.join('.');
}

function group(names,dir){
  const values=new Map();
  for(const path of names){
    if(!path.startsWith(dir+'/'))continue;
    // 同一迁移根下的子目录也共享版本空间，保留完整路径来区分不同脚本。
    const id=version(path.slice(path.lastIndexOf('/')+1));
    if(!id)continue;
    if(!values.has(id))values.set(id,new Set());
    values.get(id).add(path);
  }
  return values;
}

// 固定在本轮检出时看到的基准。无法读取基准时不得把检查当作已通过，也不向模型开放 git 凭据。
async function baseline(repo,signal){
  if(repo.migrationFiles)return repo.migrationFiles;
  if(!/^[0-9a-f]{40}$/.test(repo.migrationBase))throw Error();
  if(repo.before!==repo.migrationBase){
    signal.throwIfAborted();
    // 已核验的冲突合并树仍需在推送时复读完整父链。浅拉取会截断这里已经取全的历史。
    const depth=repo.tree&&repo.base===repo.migrationBase?[]:['--depth=1'];
    await git(repo,'fetch',...depth,'--no-tags','--no-recurse-submodules',repo.url,'refs/heads/'+repo.branch);
    if(await git(repo,'rev-parse','--verify','FETCH_HEAD^{commit}')!==repo.migrationBase)throw Error();
  }
  signal.throwIfAborted();
  const paths=await git(repo,'ls-tree','-rz','--name-only',repo.migrationBase,'--',...locations);
  repo.migrationFiles=paths.split('\0').filter(Boolean);
  return repo.migrationFiles;
}

function highest(versions){
  return [...versions.keys()].sort((left,right)=>{
    const a=left.split('.').map(Number),b=right.split('.').map(Number);
    for(let i=0;i<Math.max(a.length,b.length);i++){
      const delta=(a[i]||0)-(b[i]||0);
      if(delta)return delta;
    }
    return 0;
  }).at(-1);
}

// 并行任务只提供冲突依据。不能从派单正文、模型生成的文件或仓库自报字段授予换号权限。
const peers=new WeakMap();
const inRepo=r=>r?.kind==='code'&&r.migrationBase&&r.url&&/^refs\/heads\/steer\/[a-f0-9-]{36}\/code$/.test(r.ref);
const pathsAt=async(repo,commit)=>(await git(repo,'ls-tree','-rz','--name-only',commit,'--',...locations)).split('\0').filter(Boolean);

export async function inspectParallel(repo,signal,lookup=migrationPeers){
  if(!inRepo(repo))return;
  const state={known:new Set([...await pathsAt(repo,repo.before),...(repo.migrationFiles||[])])};
  peers.set(repo,state);
  state.branches=await lookup(repo,signal);
  signal.throwIfAborted();
}

function versionsIn(branches,dir){
  return group(branches.flatMap(b=>b.files),dir);
}

export function permittedPeer(repo,approval,dir,old,next){
  const state=peers.get(repo);
  if(!approval||!state?.branches||!state.known.has(approval.from))return false;
  const branch=state.branches.find(b=>b.ref===approval.peerRef&&b.head===approval.peerHead);
  if(!branch||branch.ref===repo.ref||!/^[a-f0-9]{40}$/.test(approval.peerHead))return false;
  const conflicting=group(branch.files,dir.slice(0,-1)).get(old);
  if(!conflicting||![...conflicting].some(f=>f!==approval.from))return false;
  const all=group([...state.known,...state.branches.flatMap(b=>b.files)],dir.slice(0,-1));
  if(Number(highest(all).split('.')[0])>=Number(next))return false;
  state.peer=branch;
  return true;
}

function parallelConflicts(paths,dir,state,conflicts){
  const others=versionsIn(state.branches,dir);
  for(const [v,names] of group(paths,dir)){
    if(others.has(v)&&[...names].some(path=>!state.known.has(path)))conflicts.add(v);
  }
}

// 同一进程内，涉及重叠仓库的开发提交排队。后一个提交必须等前一个远端读回后再核对版本。
const publishing=new Map();
export async function serialPublish(repos,signal,run){
  const keys=[...new Set(repos.filter(r=>inRepo(r)&&r.before!==r.after).map(r=>r.path.toLowerCase()))];
  const previous=keys.map(k=>publishing.get(k));
  let release;
  const done=new Promise(resolve=>{release=resolve;});
  for(const key of keys)publishing.set(key,done);
  try{
    await Promise.all(previous);
    signal?.throwIfAborted();
    return await run();
  }finally{
    for(const key of keys)if(publishing.get(key)===done)publishing.delete(key);
    release();
  }
}

// 检出与提交之间其他任务仍可发布。再次读取远端，只拦截本次实际新增的版本，不将旧分支问题转嫁给无关步骤。
export async function checkParallel(repo,signal,lookup=migrationPeers){
  if(!inRepo(repo)||repo.before===repo.after)return;
  const added=(await git(repo,'diff','--name-only','-z','--no-renames','--diff-filter=A',repo.tree||repo.before,
    repo.after,'--',...locations)).split('\0').filter(Boolean);
  if(!locations.some(dir=>group(added,dir).size))return;
  const conflicts=new Set();
  const prior=peers.get(repo)?.peer;
  try{
    const state={known:new Set(),branches:await lookup(repo,signal)};
    if(prior&&!state.branches.some(p=>p.ref===prior.ref&&p.head===prior.head))throw Error();
    for(const dir of locations)parallelConflicts(added,dir,state,conflicts);
  }catch{
    signal?.throwIfAborted();
    throw new DeliveryError('未能复核并行任务的数据库迁移编号，未推送');
  }
  if(conflicts.size)throw new DeliveryError('并行任务已占用数据库迁移版本 V'+[...conflicts].slice(0,6).join('、V')+'，未推送');

  // 测试后主线仍可能前进。只在新增迁移时随任务分支复读主线，按确切提交复用已核实的目录。
  // 普通提交遇到无关更新可以继续。换号、冲突预览的核准绑定原基准，不能自动转给新版本。
  let checked;
  return async head=>{
    signal?.throwIfAborted();
    if(!/^[a-f0-9]{40}$/.test(head))throw new DeliveryError('未能核对主线迁移版本，未推送');
    if(head===checked)return;
    if(head!==repo.migrationBase&&(prior||repo.base||await git(repo,'diff','--name-only','-z',
        '--no-renames','--diff-filter=D',repo.before,repo.after,'--',...locations)))
      throw new DeliveryError('主线已更新，需按新基准复核迁移及合并许可，未推送');
    let current;
    try{
      current=await baseline(head===repo.migrationBase?repo:{...repo,migrationBase:head,migrationFiles:undefined},signal);
    }catch{
      signal?.throwIfAborted();
      throw new DeliveryError('未能核对主线迁移版本，未推送');
    }
    const occupied=new Set();
    for(const dir of locations){
      const main=group(current,dir);
      for(const id of group(added,dir).keys())if(main.has(id))occupied.add(id);
    }
    if(occupied.size)throw new DeliveryError('主线已占用数据库迁移版本 V'+[...occupied].slice(0,6).join('、V')+
      '，未推送。仅可为本任务尚未应用的草稿换号并重新实测');
    checked=head;
  };
}

// 提前告知真实基准的版本上界，不能把推荐当成版本预留，最终仍以隔离验收为准。
export async function migrationGuide(repo,signal,parallel=false){
  if(!repo.migrationBase)return '';
  let names;
  try{
    names=await baseline(repo,signal);
  }catch{
    signal.throwIfAborted();
    return '迁移基准暂时无法读取，含迁移的仓库仍需在 Java 验收时核对。';
  }
  const heads=[];
  for(const dir of locations){
    const last=highest(group(names,dir));
    if(last)heads.push(dir+' 最高 V'+last);
  }
  if(parallel&&inRepo(repo)){
    try{
      await inspectParallel(repo,signal);
      for(const dir of locations){
        const others=versionsIn(peers.get(repo).branches,dir),last=highest(others);
        if(last)heads.push(dir+' 并行任务最高 V'+last+'，新建脚本请高于各分支最高版本');
      }
    }catch{
      signal.throwIfAborted();
      heads.push('并行版本暂不可用，含新增脚本的提交前仍须核对');
    }
  }
  if(!heads.length)return '';
  return '本轮远端迁移基准：'+heads.join('，')+'。核对草稿和任务分支。只可调整本任务新建、未提交且确认从未应用的草稿，'+
    '避免与基准或并行任务重号。已提交、已应用或状态不明时保留原件，不重写历史。';
}

export async function migrationConflict(repo,files,signal){
  if(!repo?.migrationBase)return;
  const conflicts=new Set();
  for(const dir of locations){
    const current=group(files.keys(),dir);
    if(!current.size)continue;
    const main=group(await baseline(repo,signal),dir);
    const state=peers.get(repo);
    if(state?.branches)parallelConflicts([...files.keys()],dir,state,conflicts);
    for(const [id,paths] of current){
      if(paths.size>1||main.has(id)&&[...paths].some(path=>!main.get(id).has(path)))conflicts.add(id);
    }
  }
  if(conflicts.size){
    const versions=[...conflicts].slice(0,6).map(id=>'V'+id).join('、');
    return {ok:false,code:'MIGRATION',summary:'数据库迁移版本冲突（'+versions+'）。核对基准，'+
      '仅可为本任务新增且确认尚未应用的脚本换用空闲版本，再运行全套测试。已应用或状态不明时暂停，不能改写历史。'};
  }
}
