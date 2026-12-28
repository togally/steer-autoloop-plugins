// 已有工程的 Git 数据只存在任务私有裸仓，模型可写的目录不携带 .git、远端或凭据。
import childProcess from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,lstatSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {gitCommand} from '../github-account.mjs';
import {connectionHint,remoteFor,validBranch} from './existing-remote.mjs';
import {windowsPath} from '../windows-worker.mjs';
import {allowed,bytes,dir,hash,load,manifest,sourceLimits,sourceManifest,store} from './files.mjs';

const baseRef='refs/steer/base',candidateRef='refs/heads/codex/worker-candidate';
const oid=/^[a-f0-9]{40}$/,fileLimit=8*1024*1024;
function check(ok,reason='已有仓库参数无效'){
  if(!ok)throw Error(reason);
}

function coordinates(repository,cloneUrl,branch,base,method){
  check(validBranch(branch)&&typeof base==='string'&&oid.test(base)&&!/^0+$/.test(base));
  return remoteFor(repository,cloneUrl,method);
}

function roots(gitDir,destination){
  for(const path of [gitDir,destination]){
    check(typeof path==='string'&&isAbsolute(path)&&path===resolve(path)&&dirname(path)!==path);
    if(process.platform==='win32')check(windowsPath(path));
  }
  for(const [a,b] of [[gitDir,destination],[destination,gitDir]]){
    const path=relative(a,b);
    check(isAbsolute(path)||path==='..'||path.startsWith('..'+sep),'代码与 Git 数据目录必须隔离');
  }
  for(const path of [gitDir,destination]){
    // 不经过父目录联接或别名创建新文件。
    let parent=path;
    while(!existsSync(parent)&&dirname(parent)!==parent)parent=dirname(parent);
    check(lstatSync(parent).isDirectory()&&realpathSync.native(parent)===parent,'仓库目录不是独立本地路径');
    dir(path);
  }
  check(!existsSync(join(destination,'.git')),'工作区不得包含 Git 元数据');
}

// Git 仅在受信目录内运行。只使用节点本机的 HTTPS 凭据助手或 OpenSSH，禁用用户配置、交互、hooks 和重定向。
function runner(gitDir,signal,method,index){
  return async function git(args,input){
    signal?.throwIfAborted();
    const {program,args:argv,env}=gitCommand(['-c','user.name=Steer Worker','-c',
      'user.email=steer-worker@users.noreply.github.com','-c','fetch.fsckObjects=true',...args],{method,registered:true});
    env.GIT_DIR=gitDir;
    env.GIT_NO_REPLACE_OBJECTS='1';
    if(index)env.GIT_INDEX_FILE=index;
    try{
      return await new Promise((accept,reject)=>{
        const child=childProcess.execFile(program,argv,{cwd:gitDir,env,windowsHide:true,signal,
          timeout:args[0]==='fetch'?90000:30000,encoding:'buffer',maxBuffer:40*1024*1024},
        (err,out)=>err?reject(err):accept(out));
        child.stdin.on('error',reject);
        child.stdin.end(input);
      });
    }catch{
      signal?.throwIfAborted();
      throw Error(args[0]==='fetch'?connectionHint(method):'本机 Git 操作失败（'+args[0]+'）');
    }
  };
}

const identity=gitDir=>join(gitDir,'steer-source.json');
function verifySource(gitDir,base){
  const info=load(identity(gitDir));
  const target=coordinates(info.repository,info.cloneUrl,info.branch,info.base,info.method);
  check(info.method===target.method,'本机凭据方式与仓库不符');
  check(info.base===base&&info.config===hash(bytes(join(gitDir,'config'),65536)),'仓库身份或基准发生变化');
  return info;
}

// 同时检查上级目录的大小写、Unicode 规范化和文件/目录冲突，避免跨系统落盘时互相覆盖。
function validateNames(names,depth=13){
  const seen=new Map();
  for(const name of names){
    check(typeof name==='string'&&!/[\\\uFFFD\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/u.test(name)&&
      !name.endsWith('/')&&windowsPath('~/'+name)&&name.split('/').length<=depth,'仓库路径无效');
    let prefix='';
    for(const part of name.split('/')){
      check(!/^\.git$|~[0-9]+(?:\.|$)/i.test(part),'仓库路径无效');
      prefix+=part;
      const key=prefix.normalize('NFC').toUpperCase();
      if(prefix!==name)prefix+='/';
      check(!seen.has(key)||prefix!==name&&seen.get(key)===prefix,'仓库路径冲突');
      seen.set(key,prefix);
    }
  }
}

const visible=name=>name.split('/').every(allowed);
const ignoreFile=name=>basename(name)==='.gitignore'&&name.split('/').slice(0,-1).every(allowed);
const blobId=data=>createHash('sha1').update('blob '+data.length+'\0').update(data).digest('hex');
async function readBase(git,base,referenceOnly=false){
  check((await git(['rev-parse','--verify',baseRef+'^{commit}'])).toString().trim()===base,'本机基准提交与任务不符');
  const text=new TextDecoder('utf8',{fatal:true}).decode(await git(['ls-tree','-rlz',base]));
  const tree=new Map();
  const limits=referenceOnly?sourceLimits:{budget:32*1024*1024,file:fileLimit,files:1000,depth:12};
  let budget=limits.budget;
  for(const row of text.split('\0')){
    if(!row)continue;
    const m=/^(100644|100755) blob ([a-f0-9]{40}) +(\d+)\t(.+)$/.exec(row);
    check(m,'已有仓库含链接、子模块或非法文件');
    const [,mode,id,size,name]=m;
    check(!tree.has(name)&&tree.size<limits.files&&Number(size)<=limits.file&&(budget-=Number(size))>=0,'已有仓库超出工作区限制');
    tree.set(name,{mode,id,size:Number(size)});
  }
  validateNames(tree.keys(),limits.depth+1);
  return tree;
}

// 读取对象原字节，不运行检出过滤器。中断后仅补齐同一基准的缺失文件，永不覆盖在途修改。
async function materialize(git,destination,tree,signal,referenceOnly){
  const source=[...tree].filter(([name])=>visible(name)||ignoreFile(name));
  if(!source.length)return;
  // Git 单次输出有界，避免大型参考仓库一次占用全部内存。
  let start=0;
  while(start<source.length){
    let end=start,budget=24*1024*1024;
    while(end<source.length&&(budget-=source[end][1].size)>=0)end++;
    check(end>start,'单个文件超过读取限制');
    await writeBatch(git,destination,source.slice(start,end),signal,referenceOnly?sourceLimits.file:fileLimit);
    start=end;
  }
  const listing=referenceOnly?sourceManifest(destination):manifest(destination);
  check(listing.length===source.filter(([name])=>visible(name)).length,'工作区存在额外文件，请先核对');
}

async function writeBatch(git,destination,source,signal,maximum){
  const output=await git(['cat-file','--batch'],source.map(([,row])=>row.id+'\n').join(''));
  let pos=0;
  for(const [name,{id,size,mode}] of source){
    signal?.throwIfAborted();
    const header=id+' blob '+size+'\n';
    check(output.toString('ascii',pos,pos+header.length)===header,'基准对象读取失败');
    pos+=header.length;
    const data=output.subarray(pos,pos+size);
    pos+=size;
    check(output[pos++]===10&&blobId(data)===id,'基准文件内容不一致');
    const path=join(destination,name);
    dir(dirname(path));
    if(existsSync(path))check(bytes(path,maximum).equals(data),'工作区已有变更，不能覆盖');
    else writeFileSync(path,data,{flag:'wx',mode:mode==='100755'?0o700:0o600});
  }
  check(output.length===pos,'基准对象读取失败');
}

export async function checkoutBase({repository,cloneUrl,branch,base,gitDir,destination,signal,method:login='gh',referenceOnly=false}){
  const {method,remote}=coordinates(repository,cloneUrl,branch,base,login);
  signal?.throwIfAborted();
  roots(gitDir,destination);
  const git=runner(gitDir,signal,method);
  if(!readdirSync(gitDir).length){
    check(!readdirSync(destination).length,'首次检出需要空工作区');
    await git(['init','--bare','--quiet','--template=','--object-format=sha1','--initial-branch=codex/worker-candidate']);
    store(identity(gitDir),{repository,cloneUrl,branch,base,method,config:hash(bytes(join(gitDir,'config'),65536))});
  }
  const info=verifySource(gitDir,base);
  check(info.repository===repository&&info.cloneUrl===cloneUrl&&info.branch===branch&&info.method===method,'仓库、登录方式或基准分支不匹配');
  await git(['fetch','--no-tags','--no-recurse-submodules','--no-auto-maintenance','--depth=1',
    remote,'refs/heads/'+branch]);
  check((await git(['rev-parse','--verify','FETCH_HEAD^{commit}'])).toString().trim()===base,
    '远端分支已变化，请重新核对基准');
  await git(['update-ref',baseRef,base]);
  await materialize(git,destination,await readBase(git,base,referenceOnly),signal,referenceOnly);
  return {base};
}

export async function commitCandidate({gitDir,destination,base,files,signal}){
  signal?.throwIfAborted();
  roots(gitDir,destination);
  const {method}=verifySource(gitDir,base);
  check(Array.isArray(files)&&files.length<=1000,'候选清单无效');
  const index=join(gitDir,'index-'+randomUUID());
  const git=runner(gitDir,signal,method,index);
  const original=await readBase(git,base);
  const entries=new Map();
  for(const [name,row] of original){
    // 清单外的原仓点文件和敏感文件保持原始对象，绝不从模型工作区重新收集。
    if(!visible(name))entries.set(name,row);
    if(ignoreFile(name))check(blobId(bytes(join(destination,name),fileLimit))===row.id,'基准 .gitignore 不得在工作区改写');
  }
  validateNames([...entries.keys(),...files.map(f=>f?.name)]);
  const current=manifest(destination);
  const checked=new Map(current.map(f=>[f.name,f]));
  check(checked.size===files.length,'工作区清单不完整');
  for(const {name,size,digest} of files){
    const item=checked.get(name);
    check(item&&item.size===size&&item.digest===digest,'文件与已验证的清单不符');
    const data=bytes(join(destination,name),fileLimit);
    check(hash(data)===digest,'文件在验证后发生变化');
    const before=original.get(name);
    const id=blobId(data);
    if(id!==before?.id)check((await git(['hash-object','--no-filters','-w','--stdin'],data)).toString().trim()===id,'写入候选对象失败');
    entries.set(name,{mode:before?.mode??'100644',id});
  }
  try{
    await git(['read-tree','--empty']);
    const rows=Array.from(entries,([name,{mode,id}])=>mode+' '+id+'\t'+name+'\0').join('');
    if(rows)await git(['update-index','-z','--index-info'],Buffer.from(rows));
    const tree=(await git(['write-tree'])).toString().trim();
    const rev=async object=>(await git(['rev-parse','--verify',object])).toString().trim();
    const prior=(await git(['for-each-ref','--format=%(objectname)',candidateRef])).toString().trim();
    const changed=tree!==await rev(base+'^{tree}');
    let head=base;
    if(changed){
      // 新候选总以固定基准为唯一父提交，相同清单重试不添加提交。
      if(prior&&prior!==base&&await rev(prior+'^{tree}')===tree&&await rev(prior+'^')===base)head=prior;
      else head=(await git(['commit-tree',tree,'-p',base,'-m','保存已有仓库的已核对候选'])).toString().trim();
    }
    check(oid.test(head),'候选提交无效');
    if(prior!==head)await git(['update-ref','--create-reflog',candidateRef,head,prior||'0'.repeat(40)]);
    return {head,changed};
  }finally{
    rmSync(index,{force:true});
  }
}
