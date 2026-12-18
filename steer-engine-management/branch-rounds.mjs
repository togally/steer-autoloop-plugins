// 只回收成功交付并经平台确认的临时轮次。清理指令不携带任何本机路径。
import {createHash,randomUUID} from 'node:crypto';
import {basename,dirname,join} from 'node:path';
import {lstat,readFile,readdir,realpath,rename,rm,writeFile,mkdir} from 'node:fs/promises';

const hash=data=>createHash('sha256').update(data).digest('hex');
const registry=(home,task)=>join(home,'steer-node','branch-rounds',task);
async function inventory(root){
  const files=new Map();
  let remaining=512*1024*1024,entries=50000;
  async function visit(dir,depth){
    if(depth>64)throw Error();
    for(const name of (await readdir(join(root,dir))).sort()){
      const path=join(dir,name),full=join(root,path),stat=await lstat(full);
      if(--entries<0||stat.isSymbolicLink()||name==='.git')throw Error();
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

export async function captureInputs(scope){
  if(scope.input.kickoff||scope.verification?.plan.kind==='java'||scope.input.branchPolicy?.cleanupVersion===1){
    scope.originalFiles=await inventory(scope.cwd).catch(()=>null);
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
  const path=dirname(scope.cwd);
  const files=await inventory(path);
  const expected=new Map(scope.originalFiles);
  for(const f of initial.files)expected.set(f.name,f.sha256);
  for(const [name,sum] of files){
    if(!name.startsWith('workspace/'))continue;
    const relative=name.slice('workspace/'.length);
    if(relative===scope.name || (relative==='steer-progress.md' && scope.input.handoff))continue;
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
      // 隔离后重新读回整个目录，防止检查与回收之间的路径替换。
      const temp=join(taskDir,'.cleanup-'+randomUUID());
      await rename(path,temp);
      try{
        if((await lstat(temp)).ino!==seal.inode||
           hash(JSON.stringify([...await inventory(temp)]))!==seal.digest||!allowed())throw Error();
      }catch(error){
        try{await lstat(path);}catch(e){if(e.code==='ENOENT')await rename(temp,path);}
        throw error;
      }
      await rm(temp,{recursive:true});
      removed++;
    }catch{retained=true;}
  }
  return retained?(removed?'PARTIAL':'KEPT'):'CLEANED';
}
