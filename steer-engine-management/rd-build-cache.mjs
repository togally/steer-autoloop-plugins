// 只在当前轮次为已知工具登记临时副本。未登记或身份已改变的目录不处理。
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {lstat,mkdir,realpath,readdir,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {swiftCache} from './delivery-recovery.mjs';

export async function captureBuild(scope){
  const swift=scope.input.config?.key===9,web=scope.frontendCache;
  if(!swift&&!web)return;
  const root=join(scope.cwd,'.steer-build');
  await mkdir(root,{mode:0o700});
  if(swift)await mkdir(join(root,'cache'),{mode:0o700});
  const cache=swift&&await lstat(join(root,'cache'),{bigint:true});
  return {root,web,cache,id:await lstat(root,{bigint:true})};
}

export async function cleanBuild(scope,{root,web,cache,id},stored){
  const current=await lstat(root,{bigint:true});
  if(current.dev!==id.dev||current.ino!==id.ino||await realpath(root)!==root)return;
  if(web){
    const script=fileURLToPath(new URL('./rd-web-cache.py',import.meta.url));
    const {stdout}=await promisify(execFile)('python3',['-I','-B',script,scope.cwd,
      join(scope.home,'steer-node','frontend',web.key),web.sha,String(id.ino)],{timeout:60000});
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
