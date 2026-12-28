// 仅从本机缓存按锁离线安装纯 JS 依赖，不复制工作目录中的 node_modules 或配置。
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {aclEnvironment} from '../private-path.mjs';
import {loadCatalog} from './nacos.mjs';

const lab=import.meta.dirname,windows=process.platform==='win32';
const sha=value=>createHash('sha256').update(value).digest('hex');
const assert=(v,message)=>{if(!v)throw Error(message);};
const read=file=>{
  const stat=lstatSync(file);
  assert(stat.isFile()&&stat.nlink===1&&stat.size<3*1024*1024,'只接受独立普通文件');
  return readFileSync(file);
};
const write=(path,bytes)=>{
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  writeFileSync(path,bytes,{mode:0o600,flag:'wx'});
};

function sources(target){
  const seen=new Set();
  function include(name){
    if(seen.has(name))return;
    assert(/^(?:[a-z0-9-]+\.mjs|\.\.\/(?:private-path|windows-worker|github-account)\.mjs)$/.test(name),'存在非 Lab 模块引用');
    const bytes=read(join(lab,name));
    write(join(target,name),bytes);
    seen.add(name);
    // 收集静态/动态导入与独立 Node 子进程入口，拒绝跨目录引入无关模块。
    for(const [,file] of bytes.toString().matchAll(/['"]((?:\.\.?\/)?[a-z0-9-]+\.mjs)['"]/g)){
      const next=file.replace(/^\.\//,'');
      include(name.startsWith('../')?'../'+next:next);
    }
  }
  include('start-windows.mjs');
  include('main.mjs');
  include('candidate.mjs');
  include('release.mjs');
  include('stage-skill.mjs');
  for(const file of ['Touch.swift','Touch.xcscheme','project.pbxproj'])
    write(join(target,'ios-touch',file),read(join(lab,'ios-touch',file)));
  for(const name of ['package.json','package-lock.json','public/index.html','public/app.js','public/style.css'])
    write(join(target,name),read(join(lab,name)));
  const cmd=read(join(lab,'start-windows.cmd')).toString().replace(/\r?\n/g,'\r\n');
  for(const launch of ['Start.cmd','Verify.cmd'])write(join(target,'..',launch),cmd);
  for(const file of seen)execFileSync(process.execPath,['--check',join(target,file)],{stdio:'ignore'});
}

function dependencies(target,ciBuild){
  const lock=JSON.parse(read(join(target,'package-lock.json')));
  for(const [name,pkg] of Object.entries(lock.packages)){
    if(!name)continue;
    assert(/^https:\/\/registry\.npmjs\.org\//.test(pkg.resolved)&&pkg.integrity?.startsWith('sha512-')&&
      !pkg.os&&!pkg.cpu&&!pkg.hasInstallScript&&!pkg.link,'依赖必须为锁定的跨平台纯 JS 包');
  }
  const options=['ci',ciBuild?'--prefer-offline':'--offline','--ignore-scripts','--no-audit','--no-fund','--omit=dev','--no-bin-links'];
  const cli=join(dirname(process.execPath),'node_modules','npm','bin','npm-cli.js');
  const stdio=ciBuild?'inherit':'ignore';
  try{
    if(windows&&existsSync(cli))execFileSync(process.execPath,[cli,...options],{cwd:target,stdio});
    else if(windows)execFileSync(join(process.env.SystemRoot,'System32','cmd.exe'),
      ['/d','/c','npm.cmd',...options],{cwd:target,stdio});
    else execFileSync('npm',options,{cwd:target,stdio:'ignore'});
  }catch{throw Error('离线依赖不足，请先在 Lab 目录执行 npm ci --omit=dev --ignore-scripts，再打包。');}
}

// 只允许受信的目录内容，连接参数、额外字段、密钥和任务原文都不得打入验证包。
function validatePrivate(bytes,frozen){
  const raw=JSON.parse(bytes);
  const fail='离线资料含非目录字段或疑似凭据，已停止打包';
  const only=(item,keys)=>assert(item&&typeof item==='object'&&!Array.isArray(item)&&Object.keys(item).every(k=>keys.includes(k)),fail);
  let catalog=raw;
  if(frozen)only(raw,['format','revision','manifest','prompts','manuals','observations','candidateOf']);
  else{
    only(raw,['payload','checksum']);
    only(raw.payload,['format','syncedAt','namespace','server','revision','raw']);
    assert(/^[a-f0-9]{64}$/.test(raw.payload.server)&&Number.isFinite(Date.parse(raw.payload.syncedAt))&&
      /^[a-zA-Z0-9_.-]{1,120}$/.test(raw.payload.namespace),fail);
    catalog=raw.payload.raw;
    only(catalog,['manifest','prompts','manuals']);
  }
  const spec=frozen?catalog.manifest:JSON.parse(catalog.manifest);
  const prompts=new Set([spec.analysis,spec.review||'steer-review-reply',...spec.roles.map(r=>r.prompt)]);
  const manuals=new Set(Object.keys(spec.skills).map(k=>spec.sources?.[k]||k));
  for(const [k,value] of Object.entries(catalog.prompts)){assert(prompts.has(k),fail);only(value,['version','prompt']);}
  for(const [k,value] of Object.entries(catalog.manuals)){assert(manuals.has(k),fail);only(value,['version','body']);}
  const secret=/(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[opsu]_|github_pat_|sk-|AKIA)[a-zA-Z0-9_-]{16,}|\bBearer\s+[a-z0-9._~-]{16,}|\b(?:password|passwd|access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|secret[_-]?key|authorization|cookie)\b["'\\]*\s*[:=]\s*["'\\]*[a-zA-Z0-9_+./~-]{5,}|https?:\/\/[^\s/]+:[^\s/]+@)/i;
  assert(!secret.test(bytes.toString())&&!secret.test(JSON.stringify(spec)),fail);
}

async function catalog(target,args){
  const frozen=!!args.snapshot,file=frozen?'rd-snapshot.json':'nacos-catalog.json';
  const source=resolve(args.snapshot||args.cache);
  assert(basename(source)===file&&/^[a-f0-9]{64}$/.test(args.sha256||''),'必须指定已核实的目录文件与独立 SHA-256');
  const bytes=read(source);
  assert(sha(bytes)===args.sha256,'离线目录与指定摘要不符');
  const env=frozen?{STEER_LAB_RD_SNAPSHOT_SHA256:args.sha256}:{};
  const check=await loadCatalog({cacheDir:realpathSync.native(dirname(source)),env,refresh:false});
  assert(frozen?['rd-snapshot','skill-candidate'].includes(check.source):check.source==='cache','目录来源不符');
  validatePrivate(bytes,frozen);
  write(join(target,'private',file),bytes);
  write(join(target,'private','catalog-pin.json'),JSON.stringify({file,sha256:args.sha256}));
}

async function main(){
  const str={type:'string'};
  const {values:a}=parseArgs({options:{out:str,snapshot:str,sha256:str,cache:str,check:{type:'boolean'}}});
  assert(!!a.check!==!!a.out&&(!a.out||/\.zip$/i.test(a.out)),'请选择 --check 或 --out <输出.zip>');
  assert(!(a.snapshot&&a.cache)&&!!(a.snapshot||a.cache)===!!a.sha256,'私有包只选一种目录文件并指定 --sha256');
  const out=a.out&&resolve(a.out);
  if(out)assert(!existsSync(out)&&existsSync(dirname(out)),'输出目录不存在或文件已存在，不覆盖旧包');
  const temp=realpathSync.native(mkdtempSync(join(tmpdir(),'steer-lab-package-')));
  const stage=join(temp,'bundle'),target=join(stage,'lab'),zip=join(temp,'lab.zip');
  try{
    sources(target);
    if(a.snapshot||a.cache)await catalog(target,a);
    dependencies(target,process.env.GITHUB_ACTIONS==='true'&&!a.snapshot&&!a.cache);
    const env={STEER_LAB_HOME:join(temp,'local user'),PATH:process.env.PATH,...(windows?aclEnvironment(process.env.SystemRoot): {})};
    execFileSync(process.execPath,[join(target,'start-windows.mjs'),'--check'],{cwd:stage,env,stdio:'inherit'});
    if(!out){console.log('临时目录已通过检查，未生成可交付包。');return;}
    if(windows)execFileSync(join(process.env.SystemRoot,'System32','tar.exe'),['-a','-cf',zip,'.'],{cwd:stage});
    else execFileSync('zip',['-X','-q','-r',zip,'.'],{cwd:stage,env:{PATH:process.env.PATH,COPYFILE_DISABLE:'1'}});
    const bytes=readFileSync(zip);
    write(out,bytes);
    console.log(a.sha256?'本人专用离线验证包，请勿公开。':'通用包未附带私有配置。');
    console.log('SHA-256 %s  %d 字节',sha(bytes),bytes.length);
  }finally{rmSync(temp,{recursive:true,force:true,maxRetries:3});}
}
main().catch(error=>{
  console.error(error.code||error instanceof SyntaxError?'打包失败，请检查文件路径、依赖和入口代码。':error.message);
  process.exitCode=1;
});
