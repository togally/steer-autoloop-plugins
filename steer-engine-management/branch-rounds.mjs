// 只回收成功交付并经平台确认的临时轮次。清理指令不携带任何本机路径。
import {captureBuild,cleanBuild} from './rd-build-cache.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {basename,dirname,join,posix} from 'node:path';
import {lstat,readFile,readdir,realpath,rename,rm,writeFile,mkdir} from 'node:fs/promises';

const hash=data=>createHash('sha256').update(data).digest('hex');
const registry=(home,task)=>join(home,'steer-node','branch-rounds',task);
async function inventory(root){
  const files=new Map();
  let remaining=512*1024*1024,entries=50000;
  async function visit(dir,depth){
    if(depth>64)throw Error();
    for(const name of (await readdir(join(root,dir))).sort()){
      // 目录访问用本机路径，交付、草稿与清理摘要统一按 Git 相对路径索引。
      const path=posix.join(dir,name),full=join(root,path),stat=await lstat(full);
      if(--entries<0||stat.isSymbolicLink()||name.toLowerCase()==='.git'||process.platform==='win32'&&await realpath(full)!==full)throw Error();
      if(stat.isDirectory())await visit(path,depth+1);
      else{
        if(!stat.isFile()||stat.nlink!==1||stat.size>64*1024*1024||(remaining-=stat.size)<0)throw Error();
        files.set(path,hash(await readFile(full)));
      }
    }
  }
  if(await realpath(root)!==root)throw Error();
  await visit('',0);
  return files;
}

const digest=async path=>hash(JSON.stringify([...await inventory(path)]));
const stamp=async path=>{
  if(await realpath(path)!==path)throw Error();
  const st=await lstat(path,{bigint:true});
  if(!st.isDirectory())throw Error();
  return st.dev+'-'+st.ino;
};

// 只登记当前原生 Worker 领取时已创建的隔离副本。失败或重启不追扫旧目录。
async function register(scope){
  const {cwd,task,baseDir,repos,input}=scope,round=dirname(cwd);
  if(!scope.draftWorker||!repos?.length||!input.githubDelivery||input.kickoff||input.deliveryOnly||
     input.migration||input.branchPolicy?.cleanupVersion!==1||!scope.originalFiles||
     !/^[0-9a-f-]{36}$/.test(task)||dirname(round)!==join(baseDir,'.steer-tasks',task)||
     !/^round-[a-zA-Z0-9]{6}$/.test(basename(round))||basename(cwd)!=='workspace')return;
  const workspace=await stamp(cwd),git=[];
  for(const repo of repos){
    const path=repo.meta;
    if(dirname(path)!==round||!/^git-[a-zA-Z0-9]{6}$/.test(basename(path))||repo.tree)continue;
    git.push({path,repo,identity:await stamp(path),sum:await digest(path).catch(()=>null)});
  }
  const build=await captureBuild(scope);
  scope.cleanTemporary=async stored=>{
    if(scope.cwd!==cwd||await stamp(cwd)!==workspace)return;
    // Git 数据位于沙箱外。仅回收远端已核对、检出后一个字节也没有改变的临时库。
    let safe=true;
    if(stored)for(const {path,repo,identity,sum} of git){
      if(!/^[a-f0-9]{40}$/.test(repo.before)||repo.before!==repo.after)continue;
      try{
        if(!sum||await stamp(path)!==identity)throw Error();
        await removeChecked(path,async moved=>await stamp(moved)===identity&&await digest(moved)===sum);
      }catch{safe=false;}
    }
    if(build&&(stored||build.web)&&!await cleanBuild(scope,build,stored))return false;
    return safe;
  };
}

export async function captureInputs(scope){
  if(scope.input.kickoff||scope.verification?.plan.kind==='java'||scope.input.branchPolicy?.cleanupVersion===1){
    scope.originalFiles=await inventory(scope.cwd).catch(()=>null);
    await register(scope).catch(()=>{});
  }
}

// 比对全量隔离副本，包含 Git 忽略项。讨论阶段不允许用构建缓存或未声明文件绕开只读约束。
export async function kickoffUnchanged(scope){
  if(!scope.originalFiles)return false;
  const files=await inventory(scope.cwd).catch(()=>null);
  if(!files)return false;
  files.delete(scope.name);
  files.delete('steer-kickoff.txt');
  if(scope.input.handoff)files.delete('steer-progress.md');
  if(files.size!==scope.originalFiles.size)return false;
  for(const [name,sha] of scope.originalFiles)if(files.get(name)!==sha)return false;
  return true;
}

// 归档失败不改变交付结论，但该轮次永久退出自动清理范围。
export async function sealRound(scope,initial,proof){
  if(!scope.originalFiles)return;
  if(scope.cleanTemporary&&initial.outcome==='completed'){
    scope.receiptCleanup={hash:proof.hash,run:async stored=>{
      if(await scope.cleanTemporary(stored))await seal(scope,initial,proof);
    }};
    return;
  }
  await seal(scope,initial,proof);
}

export async function confirmed(scope,packet,answer){
  const pending=scope.receiptCleanup;
  if(!pending||packet.payload?.outcome!=='done'||packet.proof?.hash!==pending.hash||
     answer?.status!==200||Object.hasOwn(answer,'storedProof')&&answer.storedProof!==pending.hash)return;
  delete scope.receiptCleanup;
  // 旧引擎只有成功状态。仅核对独立原包仍在的依赖副本，保留 Git 和 Swift 现场，照常尝试封存。
  await pending.run(answer.storedProof===pending.hash);
}

async function seal(scope,initial,proof){
  const path=dirname(scope.cwd);
  const files=await inventory(path);
  const expected=new Map(scope.originalFiles);
  for(const f of initial.files)expected.set(f.name,f.sha256);
  for(const [name,sum] of files){
    if(!name.startsWith('workspace/'))continue;
    const relative=name.slice('workspace/'.length);
    if(relative===scope.name || (relative==='steer-progress.md' && scope.input.handoff))continue;
    // 仅允许构建副本中与本轮已校验原件逐字相同的文件，构建产物、修改或未知文件阻止整轮回收。
    if(scope.cleanTemporary&&relative.startsWith('.steer-build/web/')&&scope.frontendCache){
      const source=scope.frontendCache.prefix+'/'+relative.slice('.steer-build/web/'.length);
      if(files.get('workspace/'+source)===sum)continue;
    }
    if(expected.get(relative)!==sum)return;
    expected.delete(relative);
  }
  if(expected.size)return;
  const dir=registry(scope.home,scope.task);
  await mkdir(dir,{recursive:true,mode:0o700});
  await writeFile(join(dir,scope.event+'.json'),JSON.stringify({path,proof:proof.hash,
    digest:hash(JSON.stringify([...files])),inode:(await lstat(path)).ino}),{flag:'wx',mode:0o600});
}

export async function reclaimRounds(home,plan,allowed){
  const dir=registry(home,plan.task);
  if(!Array.isArray(plan.rounds)||!plan.rounds.length||await realpath(dir)!==dir)return 'KEPT';
  let retained=false,removed=0;
  for(const [event,proof] of plan.rounds){
    if(!/^[1-9]\d{0,18}$/.test(event)||!/^[a-f0-9]{64}$/.test(proof))return 'KEPT';
    try{
      const seal=JSON.parse(await readFile(join(dir,event+'.json'),'utf8'));
      const path=seal.path,taskDir=dirname(path);
      if(seal.proof!==proof||basename(taskDir)!==plan.task||basename(dirname(taskDir))!=='.steer-tasks'||
          !/^round-[a-zA-Z0-9]{6}$/.test(basename(path))||await realpath(path)!==path||
          (await lstat(path)).ino!==seal.inode||!allowed())throw Error();
      await removeChecked(path,async temp=>(await lstat(temp)).ino===seal.inode&&
        await digest(temp)===seal.digest&&allowed());
      removed++;
    }catch{retained=true;}
  }
  return retained?(removed?'PARTIAL':'KEPT'):'CLEANED';
}

// 隔离后重新读回整个目录，防止检查与回收之间的路径替换。
async function removeChecked(path,valid){
  const temp=join(dirname(path),'.cleanup-'+randomUUID());
  await rename(path,temp);
  try{
    if(!await valid(temp))throw Error();
  }catch(error){
    try{await lstat(path);}catch(e){if(e.code==='ENOENT')await rename(temp,path);}
    throw error;
  }
  await rm(temp,{recursive:true});
}
