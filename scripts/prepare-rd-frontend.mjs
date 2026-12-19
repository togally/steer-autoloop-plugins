// 节点管理员只对已审核的公共 npm 依赖执行本脚本，禁止让派单直接触发联网安装。
import {gzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir,homedir} from 'node:os';
import {copyFile,mkdir,mkdtemp,readFile,realpath,rename,rm,stat,writeFile} from 'node:fs/promises';
import {frontendKey,maxBundle} from '../steer-engine-management/rd-frontend.mjs';

process.umask(0o077);
const source=await realpath(process.argv[2]);
const base=join(await realpath(process.argv[3]||join(homedir(),'.agent-autoloop')),'steer-node','frontend');
const temp=await mkdtemp(join(await realpath(tmpdir()),'steer-deps-'));
try{
  const key=await frontendKey(source);
  for(const file of ['package.json','package-lock.json'])await copyFile(join(source,file),join(temp,file));
  if(await frontendKey(temp)!==key)throw Error('依赖清单已变化');
  const manifest=JSON.parse(await readFile(join(temp,'package.json'),'utf8'));
  const lock=JSON.parse(await readFile(join(temp,'package-lock.json'),'utf8'));
  const entries=Object.entries(lock.packages||{}).filter(([k])=>k);
  if(lock.lockfileVersion!==3||!entries.length||manifest.workspaces||manifest.overrides||
     [manifest.dependencies,manifest.devDependencies,manifest.optionalDependencies,manifest.peerDependencies]
       .some(m=>Object.values(m||{}).some(v=>typeof v!=='string'||!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(v)))||
     entries.some(([k,p])=>!/^node_modules\//.test(k)||k.includes('..')||p.link||
       !/^https:\/\/registry\.npmjs\.org\/(?:@[\w.-]+\/)?[\w.-]+\/-\/[\w.+-]+\.tgz$/.test(p.resolved)||
       !/^sha512-[A-Za-z0-9+/]{86}==$/.test(p.integrity)))throw Error('只允许固定版本的公开 npm 依赖和完整 v3 锁文件');
  const opts={cwd:temp,timeout:180000,stdio:'ignore',env:{PATH:process.env.PATH,HOME:temp,
    npm_config_userconfig:'/dev/null',npm_config_globalconfig:join(temp,'empty-config'),COPYFILE_DISABLE:'1'}};
  execFileSync('npm',['ci','--ignore-scripts','--no-audit','--no-fund','--registry=https://registry.npmjs.org/'],opts);
  execFileSync('tar',['-czf','deps.tgz','node_modules'],opts);
  const file=join(temp,'deps.tgz');
  if((await stat(file)).size>maxBundle)throw Error('离线包过大');
  const bytes=await readFile(file);
  // Worker 的 Node 可能在沙箱不可读的用户目录。仅复制运行此命令的 Node，不复制主目录或配置。
  const runtime=gzipSync(await readFile(process.execPath),{level:1});
  if(runtime.length>maxBundle)throw Error('Node 运行时过大');
  const sha=createHash('sha256').update(bytes).update(runtime).digest('hex');
  await mkdir(base,{recursive:true,mode:0o700});
  if(await realpath(base)!==base)throw Error('缓存目录不能链接');
  const stage=await mkdtemp(join(base,'.incoming-'));
  try{
    for(const [suffix,data] of [['.tgz',bytes],['.node.gz',runtime],['.sha256',sha]]){
      await writeFile(join(stage,key+suffix),data,{flag:'wx',mode:0o600});
      await rename(join(stage,key+suffix),join(base,key+suffix));
    }
  }finally{await rm(stage,{recursive:true,force:true});}
  console.log('本机依赖已准备',key,bytes.length);
}finally{await rm(temp,{recursive:true,force:true});}
