// Mac 操作人手动执行 node scripts/verify-existing.mjs /独立私有目录/RUN.json。
// 只信任本机选择的检查程序。不要把候选仓的清单、任务消息或下载文件当作 RUN.json。
import {parseRemote,remoteFor,validDevelopmentBranch} from '../steer-engine-management/lab/existing-remote.mjs';
import {spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {closeSync,constants,createReadStream,existsSync,fstatSync,lstatSync,mkdirSync,openSync,
  readFileSync,realpathSync,renameSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {userInfo} from 'node:os';
import {basename,dirname,isAbsolute,join,resolve,sep} from 'node:path';

class Invalid extends Error {}
const check=(ok,why)=>{if(!ok)throw new Invalid(why);};
const record=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const text=(v,re)=>typeof v==='string'&&re.test(v);
const oid=v=>text(v,/^[a-f0-9]{40}$/)&&!/^0+$/.test(v);
const list=v=>Array.isArray(v)&&v.length>0&&v.length<=32;
const inside=(root,path)=>root===path||path.startsWith(root+sep);
const local=path=>typeof path==='string'&&isAbsolute(path)&&!path.startsWith('//')&&
  path===resolve(path)&&realpathSync.native(path)===path;
const owner=process.getuid?.();
const sensitive=/(?:token|secret|password|passwd|credential|auth|cookie|keychain|(?:^|_)key(?:_|$)|gh[pousr]_|github_pat_|(?:^|[^a-z])sk-|Bearer\s|https?:\/\/[^/\s]+@)/i;

function privateDir(path){
  const stat=lstatSync(path);
  check(local(path)&&stat.isDirectory()&&stat.uid===owner&&!(stat.mode&0o077),
    '请使用本人所有的独立本机目录并设为 0700');
  for(let p=path;dirname(p)!==p;p=dirname(p)){
    check(!existsSync(join(p,'.git'))&&!(existsSync(join(p,'HEAD'))&&existsSync(join(p,'objects'))),
      '验证配置不得放在 Git 工程内');
  }
}

function readConfig(path){
  const stat=lstatSync(path);
  check(stat.isFile()&&stat.uid===owner&&stat.nlink===1&&!(stat.mode&0o077)&&stat.size<=1024*1024,
    'RUN.json 须为本人所有的独立本机文件，权限 0600，大小不超过 1 MiB');
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const opened=fstatSync(fd);
    check(stat.ino===opened.ino&&stat.dev===opened.dev,'验证配置已更换');
    return readFileSync(fd,'utf8');
  }finally{closeSync(fd);}
}

function validate(config,root){
  check(record(config)&&text(config.taskId,/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)&&
    Number.isSafeInteger(config.input)&&config.input>0&&Number.isSafeInteger(config.version)&&config.version>=0&&
    text(config.digest,/^[a-f0-9]{64}$/)&&list(config.repositories),'任务编号、轮次、版本、摘要或仓库清单无效');
  const names=new Set(),paths=[root];
  for(const r of config.repositories){
    try{remoteFor(r?.repository,r?.cloneUrl);}
    catch{throw new Invalid('仓库或克隆地址无效');}
    check(record(r)&&!sensitive.test(r.repository)&&
      validDevelopmentBranch(r.branch)&&
      oid(r.base)&&oid(r.head)&&r.base!==r.head&&list(r.checks),'仓库、开发分支、提交或检查清单无效');
    check(!names.has(r.repository.toLowerCase()),'重复仓库');
    names.add(r.repository.toLowerCase());
    check(local(r.directory)&&lstatSync(r.directory).isDirectory()&&
      paths.every(p=>!inside(p,r.directory)&&!inside(r.directory,p)),r.repository+' 需要独立的本机检出目录');
    paths.push(r.directory);
  }
  for(const r of config.repositories){
    const seen=new Set();
    for(const c of r.checks){
      check(record(c)&&text(c.name,/^[\p{L}\p{N} ._-]{1,80}$/u)&&c.name.trim()&&!sensitive.test(c.name)&&
        !seen.has(c.name)&&Array.isArray(c.args)&&c.args.every(x=>typeof x==='string'&&!x.includes('\0')),
        r.repository+' 的检查名称或参数数组无效');
      seen.add(c.name);
      check(typeof c.program==='string'&&isAbsolute(c.program)&&!c.program.startsWith('//')&&existsSync(c.program),
        c.name+' 需要本机可执行程序的绝对路径');
      const program=realpathSync.native(c.program),stat=lstatSync(program);
      check(stat.isFile()&&[0,owner].includes(stat.uid)&&!(stat.mode&0o022)&&(stat.mode&0o111)&&
        !config.repositories.some(row=>inside(row.directory,program)||inside(row.directory,c.program)),
        c.name+' 的检查程序必须由本人或系统维护，且位于候选仓之外');
      check(c.env===undefined||record(c.env)&&Object.entries(c.env).every(([key,value])=>
        /^[A-Z][A-Z0-9_]*$/.test(key)&&!sensitive.test(key)&&
        !/^(?:PATH$|HOME$|TMPDIR$|SHELL$|ENV$|BASH|GIT|LD_|DYLD_|NODE_|SSH|NPM_|PYTHON|RUBY|PERL)/.test(key)&&
        typeof value==='string'&&!value.includes('\0')&&!sensitive.test(value)),c.name+' 含不允许的环境变量');
    }
  }
}

// 核对离线对象和文件原字节，不执行仓库内钩子、外部 diff、过滤器或凭据助手。
const systemPath='/usr/bin:/bin:/usr/sbin:/sbin';
function verify({directory,repository,cloneUrl,branch,base,head}){
  const assert=(ok,why)=>check(ok,repository+' '+why);
  const git=(...args)=>{
    const r=spawnSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],
      {cwd:directory,shell:false,encoding:'utf8',maxBuffer:4*1024*1024,timeout:30000,
        env:{PATH:systemPath,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_ALLOW_PROTOCOL:'',
          GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0'}});
    assert(!r.error&&r.status===0,'无法核对 Git '+(args[0]==='config'?'origin':args[0]));
    return r.stdout.replace(/\n$/,'');
  };
  assert(local(directory)&&git('rev-parse','--show-toplevel')===directory,'检出根目录不符');
  const url=git('config','--local','--no-includes','--get-all','remote.origin.url');
  let origin;
  try{origin=parseRemote(url);}catch{throw new Invalid('origin 与指定仓库不符');}
  assert(origin.repository===repository&&(cloneUrl===undefined||origin.cloneUrl===cloneUrl)&&
    git('remote','get-url','--all','origin')===url,
    'origin 与指定仓库不符');
  assert(git('rev-parse','--verify','HEAD')===head,'HEAD 与指定版本不符');
  // 单分支浅克隆可能没有开发分支。如果存在本地跟踪引用，则不能忽略基准漂移。
  const ref='refs/remotes/origin/'+branch;
  const snapshot=git('for-each-ref','--format=%(refname) %(objectname)',ref).split('\n').find(line=>line.startsWith(ref+' '));
  assert(!snapshot||snapshot===ref+' '+base,'本地跟踪的开发分支与指定基准不符');
  const parents=git('cat-file','commit',head).split('\n\n',1)[0].split('\n').filter(l=>l.startsWith('parent '));
  assert(parents.length===1&&parents[0]==='parent '+base,'基准必须为候选的唯一父提交');
  const tree=git('ls-tree','-rz',head).split('\0').filter(Boolean);
  const index=git('ls-files','--stage','-z').split('\0').filter(Boolean);
  assert(tree.length===index.length,'暂存区与候选不符');
  for(const [i,row] of tree.entries()){
    const m=/^(100644|100755) blob ([a-f0-9]{40})\t([^\r\n\uFFFD]+)$/u.exec(row);
    assert(m,'不支持链接、子模块或异常文件名');
    const [,mode,id,name]=m;
    assert(index[i]===mode+' '+id+' 0\t'+name,'暂存区与候选不符');
    const file=join(directory,name),stat=lstatSync(file,{throwIfNoEntry:false});
    assert(inside(directory,file)&&stat?.isFile()&&stat.nlink===1&&local(file)&&
      Boolean(stat.mode&0o100)===(mode==='100755'),'跟踪文件缺失、类型或执行权限变化');
    const data=readFileSync(file);
    assert(createHash('sha1').update('blob '+data.length+'\0').update(data).digest('hex')===id,'跟踪文件内容已变化');
  }
  assert(!git('ls-files','--others','--exclude-standard','-z'),'有未跟踪文件，请将生成物放在工程外或由工程自行忽略');
}

async function logHash(path){
  const stat=lstatSync(path,{throwIfNoEntry:false});
  check(stat?.isFile()&&stat.uid===owner&&stat.nlink===1&&!(stat.mode&0o077),'检查日志已缺失或权限异常');
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(path,{flags:constants.O_RDONLY|constants.O_NOFOLLOW}))hash.update(chunk);
  return hash.digest('hex');
}
async function execute(config,root){
  const {taskId,input,version,digest,repositories}=config;
  const results=[],logs=[];
  repositories.forEach(verify);
  for(const {repository,cloneUrl,base,head,directory,checks} of repositories){
    const row={repository,cloneUrl,base,head,checks:[]};
    results.push(row);
    for(const {name,program,args,env} of checks){
      const path=join(root,'check-'+results.length+'-'+(row.checks.length+1)+'-'+randomUUID()+'.log');
      const label=repository+' '+name+'，日志 '+basename(path);
      const fd=openSync(path,'wx',0o600);
      let child;
      try{
        child=spawnSync(program,args,{cwd:directory,shell:false,stdio:['ignore',fd,fd],timeout:60*60*1000,
          env:{PATH:[dirname(program),dirname(process.execPath),systemPath,'/opt/homebrew/bin','/usr/local/bin'].join(':'),
            HOME:userInfo().homedir,LANG:'en_US.UTF-8',...env}});
      }finally{closeSync(fd);}
      check(!child.error&&child.status===0,label+'，执行失败 '+(child.error?.code||child.signal||child.status));
      // 任一命令都可能影响其他仓库，下一项开始前必须整组重验。
      repositories.forEach(verify);
      const receipt={name,digest:await logHash(path)};
      logs.push({path,receipt});
      row.checks.push(receipt);
      console.log(label+'，通过');
    }
  }
  for(const {path,receipt} of logs)check(await logHash(path)===receipt.digest,'检查日志在执行后发生变化');
  return {taskId,input,version,digest,status:'pass',results};
}

async function main(){
  check(owner!==undefined&&process.argv.length===3&&basename(process.argv[2])==='RUN.json'&&
    !/^(?:[a-z][a-z0-9+.-]*:|\/\/|\\\\)/i.test(process.argv[2]),
    '请在本机运行 node scripts/verify-existing.mjs /独立私有目录/RUN.json');
  const path=resolve(process.argv[2]),root=dirname(path);
  privateDir(root);
  const lock=join(root,'.verify-existing.lock'),proof=join(root,'proof.json'),temp=proof+'.'+randomUUID();
  try{mkdirSync(lock,{mode:0o700});}catch{throw new Invalid('已有验证在执行或存在未清理的锁目录');}
  try{
    // 先撤销旧成功回执，新结果在所有仓库和日志核验完成后一次落盘。
    if(lstatSync(proof,{throwIfNoEntry:false}))unlinkSync(proof);
    const raw=readConfig(path);
    let config;
    try{config=JSON.parse(raw);}catch{throw new Invalid('RUN.json 格式错误');}
    validate(config,root);
    const receipt=await execute(config,root);
    privateDir(root);
    check(readConfig(path)===raw,'验证配置在执行期间发生变化');
    writeFileSync(temp,JSON.stringify(receipt,null,2)+'\n',{flag:'wx',mode:0o600,flush:true});
    renameSync(temp,proof);
  }catch(e){
    if(lstatSync(proof,{throwIfNoEntry:false}))unlinkSync(proof);
    throw e;
  }finally{
    try{rmdirSync(lock);}
    catch{
      if(lstatSync(proof,{throwIfNoEntry:false}))unlinkSync(proof);
      throw new Invalid('验证锁目录异常，未保留通过回执');
    }
  }
  console.log('全部通过，已生成 proof.json');
}
main().catch(e=>{
  console.error(e instanceof Invalid?e.message:'本机验证失败，请检查目录和文件权限 '+(e.code||''));
  process.exitCode=1;
});
