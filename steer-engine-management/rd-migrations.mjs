// 只检查约定的 Flyway 目录。基准来自协调器检出的远端分支，不接受工作区指定的路径或提交。
import {git} from './development-github.mjs';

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
    const id=version(path.slice(dir.length+1));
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
    await git(repo,'fetch','--depth=1','--no-tags','--no-recurse-submodules',repo.url,'refs/heads/'+repo.branch);
    if(await git(repo,'rev-parse','--verify','FETCH_HEAD^{commit}')!==repo.migrationBase)throw Error();
  }
  signal.throwIfAborted();
  const paths=await git(repo,'ls-tree','-rz','--name-only',repo.migrationBase,'--',...locations);
  repo.migrationFiles=paths.split('\0').filter(Boolean);
  return repo.migrationFiles;
}

export async function migrationConflict(repo,files,signal){
  if(!repo?.migrationBase)return;
  const conflicts=new Set();
  for(const dir of locations){
    const current=group(files.keys(),dir);
    if(!current.size)continue;
    const main=group(await baseline(repo,signal),dir);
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
