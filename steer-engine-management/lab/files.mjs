import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,mkdirSync,openSync,closeSync,readFileSync,fstatSync,realpathSync,renameSync,writeFileSync,readdirSync,constants} from 'node:fs';
import {join,resolve} from 'node:path';

export const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v);
export const time=()=>new Date().toISOString();
export const hash=x=>createHash('sha256').update(x).digest('hex');
export function dir(path){
  mkdirSync(path,{mode:0o700,recursive:true});
  if(!lstatSync(path).isDirectory()||realpathSync.native(path)!==resolve(path))throw Error('任务文件夹存在链接或路径变化');
  return path;
}
export function store(path,obj){
  const tmp=path+'.'+randomUUID();
  writeFileSync(tmp,JSON.stringify(obj),{flag:'wx',mode:0o600,flush:true});
  renameSync(tmp,path);
}
export function bytes(path,maximum){
  const before=lstatSync(path);
  if(!before.isFile()||before.size>maximum||before.nlink!==1||realpathSync.native(path)!==path)
    throw Error('文件超过大小限制或不是独立的本地普通文件');
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const s=fstatSync(fd);
    if(s.ino!==before.ino||s.dev!==before.dev||s.size!==before.size||s.nlink!==1)throw Error('文件已被更换');
    return readFileSync(fd);
  }finally{closeSync(fd);}
}
export const load=path=>JSON.parse(bytes(path,16*1024*1024).toString());
const ignore=new Set(['node_modules','target','dist','build','coverage','__pycache__']);
export const allowed=name=>!name.startsWith('.')&&!ignore.has(name)&&!/[\\:\x00-\x1f]/.test(name)&&
  !/(?:^|[._-])(?:secret|passwd|password|token|credential|private|id_rsa|id_ed25519|auth|env)(?:$|[._-])/i.test(name);
const visible=/\.(?:txt|md|csv|json|html|css|js|ts|jsx|tsx|mjs|cjs|vue|java|sql|xml|swift|kt|py|go|rs|sh|ps1|yaml|yml|toml|properties)$/i;
// 交付清单按当前工作区生成，浏览器只能在清单中按精确名称取回文本副本。
export function manifest(root){
  return inspect(root,1000,32*1024*1024,8*1024*1024,12);
}

// 大型参考工程不进入交付。单独限制读取资源，交付清单仍使用原有上限。
export const sourceLimits=Object.freeze({files:12000,budget:128*1024*1024,file:16*1024*1024,depth:24});
export function sourceManifest(root){
  return inspect(root,sourceLimits.files,sourceLimits.budget,sourceLimits.file,sourceLimits.depth);
}
function inspect(root,countLimit,total,fileLimit,depthLimit){
  const result=[];
  let budget=total,count=0;
  function walk(path,prefix,depth){
    if(depth>depthLimit||realpathSync.native(path)!==path)throw Error('工作区目录层级或引用不合法');
    for(const item of readdirSync(path,{withFileTypes:true})){
      if(!allowed(item.name))continue;
      if(++count>countLimit)throw Error('验证项目文件太多，请精简样例');
      const local=join(path,item.name),name=prefix+item.name;
      if(item.isDirectory())walk(local,name+'/',depth+1);
      else if(item.isFile()){
        const data=bytes(local,Math.min(budget,fileLimit));
        budget-=data.length;
        result.push({name,size:data.length,digest:hash(data),preview:visible.test(name)&&data.length<=128*1024});
      }else throw Error('工作区不得包含链接或特殊文件');
    }
  }
  walk(root,'',0);
  return result.sort((a,b)=>a.name.localeCompare(b.name));
}
export function preview(root,files,name){
  const f=files.find(f=>f.preview&&f.name===name);
  if(!f||name.split('/').some(n=>!allowed(n)||!n))throw Error('本轮无此可预览文件');
  const data=bytes(join(root,name),128*1024);
  if(hash(data)!==f.digest)throw Error('成果内容已变化，请重新核验');
  const s=new TextDecoder('utf8',{fatal:true}).decode(data);
  if(/\x00|-----BEGIN .*PRIVATE KEY|Bearer [A-Za-z0-9._-]{12}|(?:gh[pousr]_|sk-)[A-Za-z0-9_-]{16}/i.test(s))throw Error('此文件不允许直接预览');
  return s;
}
