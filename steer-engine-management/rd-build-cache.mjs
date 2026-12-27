// 只在当前轮次为已知工具登记临时副本。未登记或身份已改变的目录不处理。
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {lstat,mkdir,realpath,readdir,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {swiftCache} from './delivery-recovery.mjs';
import {permitted,sensitive} from './development-preflight.mjs';

const identity=stat=>stat.dev+'-'+stat.ino;
async function directory(path){
  const stat=await lstat(path,{bigint:true});
  if(!stat.isDirectory()||await realpath(path)!==path)throw Error();
  return identity(stat);
}

const frontendFile=/^(?:package(?:-lock)?\.json|(?:src\/(?:[\w-]+\/)*)?[\w.-]+\.(?:[jt]sx?|mjs|vue|s?css))$/;
const protectedFile=/(?:secret|password|credential|token|key|private|auth|env|proof|evidence|receipt|snapshot|capture|report|test|spec|audit|result|node_modules|dist|output|generated)/i;

// 在执行者进入前独占创建空副本目录。清单只来自本轮预置依赖对应的代码库，不采信构建后的文件列表。
async function captureWeb(scope,root,{key,sha,prefix}){
  const path=join(root,'web');
  await mkdir(path,{mode:0o700});
  const ids={root:await directory(scope.cwd),build:await directory(root),web:await directory(path)};
  const repo=scope.repos.find(r=>r.kind==='code'&&r.prefix===prefix&&r.dir===join(scope.cwd,prefix));
  if(!repo||!/^code\/[\w.-]+\/[\w.-]+$/.test(prefix)||prefix.split('/').some(p=>p==='.'||p==='..')||
      (await readdir(path)).length)throw Error();
  const files=[];
  for(const [name,sum] of scope.originalFiles){
    if(!name.startsWith(prefix+'/'))continue;
    const relative=name.slice(prefix.length+1);
    if(!permitted(relative)||!frontendFile.test(relative)||protectedFile.test(relative))continue;
    files.push([relative,sum]);
  }
  return {key,sha,ids,copies:{prefix,repo:await directory(repo.dir),files,sensitive:sensitive.source}};
}

export async function captureBuild(scope){
  const swift=scope.input.config?.key===9;
  if(!swift&&!scope.frontendCache)return;
  const root=join(scope.cwd,'.steer-build');
  await mkdir(root,{mode:0o700});
  const web=scope.frontendCache&&await captureWeb(scope,root,scope.frontendCache);
  if(swift)await mkdir(join(root,'cache'),{mode:0o700});
  const cache=swift&&await lstat(join(root,'cache'),{bigint:true});
  return {root,web,cache,id:await lstat(root,{bigint:true})};
}

export async function cleanBuild(scope,{root,web,cache,id},stored){
  const current=await lstat(root,{bigint:true});
  if(current.dev!==id.dev||current.ino!==id.ino||await realpath(root)!==root)return;
  if(web){
    const source=scope.frontendCache;
    if(source?.key!==web.key||source.sha!==web.sha||source.prefix!==web.copies.prefix)return;
    const script=fileURLToPath(new URL('./rd-web-cache.py',import.meta.url));
    const pending=promisify(execFile)('python3',['-I','-B',script,scope.cwd,
      join(scope.home,'steer-node','frontend',web.key),web.sha],{timeout:60000});
    // 大型仓库的清单不能放进命令行。旧引擎缺少落盘证明时不发送任何源码候选。
    pending.child.stdin.on('error',()=>{});
    pending.child.stdin.end(JSON.stringify({ids:web.ids,copies:stored===true?web.copies:null}));
    const {stdout}=await pending;
    for(const name of ['.steer-node.gz','.steer-web-'+web.key+'.tgz']){
      if(stdout.split('\n').includes(name))scope.originalFiles.delete(name);
    }
  }
  if(stored&&cache){
    const local=await lstat(join(root,'cache'),{bigint:true});
    if(local.ino!==cache.ino||local.dev!==cache.dev)return;
    async function visit(relative,depth){
      const path=join(root,relative);
      if(await realpath(path)!==path)return;
      for(const entry of await readdir(path,{withFileTypes:true})){
        const name=join(relative,entry.name);
        if(depth===0&&entry.isDirectory()&&/^[A-Z0-9]{5,32}$/.test(entry.name))await visit(name,1);
        else if(entry.isFile()&&await swiftCache(root,name))await unlink(join(root,name));
      }
    }
    await visit('cache',0);
  }
  return true;
}
