// 仅管理 Worker 自己的 Codex 副本。保留系统版本、原运行配置、已启动任务和上一版目录。
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdirSync,readFileSync,statSync,renameSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
const run=promisify(execFile);
const semver=/^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const app='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const statePath=home=>join(home,'steer-node','codex-update.json');
const tools=home=>join(home,'steer-tools','codex');
const cli=dir=>join(dir,'node_modules','.bin','codex');
const env=()=>({PATH:[dirname(process.execPath),'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin'].join(':'),HOME:process.env.HOME,LANG:'en_US.UTF-8'});

export function newer(version,previous) {
  if (!semver.test(version)) return false;
  if (!semver.test(previous)) return true;
  const parts=previous.split('.');
  for(const [i,n] of version.split('.').entries()) if (+n!==+parts[i]) return +n>+parts[i];
  return false;
}
function read(home){
  try{return JSON.parse(readFileSync(statePath(home),'utf8'))||{};}catch{return {};}
}
function write(home,data){
  const target=statePath(home),temp=target+'.'+randomUUID();
  writeFileSync(temp,JSON.stringify(data),{flag:'wx',mode:0o600});
  renameSync(temp,target);
}
function version(bin) {
  try{return /^codex-cli (\d+\.\d+\.\d+)$/.exec(execFileSync(bin,['--version'],
    {cwd:'/',env:env(),timeout:4000,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim())?.[1];}catch{}
}
export function selectedCodex(runtime) {
  if (!runtime.codex || process.platform==='win32') return runtime;
  const saved=read(runtime.home);
  if(saved.base!==runtime.codex || !semver.test(saved.version)) return runtime;
  const binary=saved.app ? app : cli(join(tools(runtime.home),saved.version));
  if(binary===runtime.codex || version(binary)!==saved.version || !newer(saved.version,version(runtime.codex))) return runtime;
  return {...runtime,codex:binary};
}

// 不接受任务指定的镜像、包名、路径或命令。禁止安装脚本，隔离自检通过才原子切换。
async function fromRegistry(home,current) {
  const base=tools(home);
  mkdirSync(base,{recursive:true,mode:0o700});
  const opts={cwd:base,env:env(),timeout:300000,maxBuffer:1024*1024};
  const flags=['--registry=https://registry.npmjs.org','--userconfig=/dev/null','--ignore-scripts','--no-fund','--no-audit','--fetch-retries=1'];
  const latest=(await run('npm',['view','@openai/codex@latest','version',...flags],opts)).stdout.trim();
  if(!newer(latest,current)) return;
  const target=join(base,latest);
  if(version(cli(target))!==latest){
    const stage=mkdtempSync(join(base,'.stage-'));
    try{
      await run('npm',['install','--prefix',stage,'--omit=dev','--include=optional','@openai/codex@'+latest,...flags],opts);
      if(version(cli(stage))!==latest) throw Error('Codex 版本校验失败');
      renameSync(stage,target);
    } finally {rmSync(stage,{recursive:true,force:true});}
  }
  return cli(target);
}
export async function maintainCodex(runtime,root,verify,log,force=false,fetchCli=fromRegistry){
  if(!runtime.codex || process.platform==='win32') return false;
  const {home}=runtime, previous=read(home),now=Date.now();
  if(previous.base===runtime.codex && now-previous.checked<(force?60000:86400000)) return false;
  const lock=statePath(home)+'.lock';
  try {
    if(now-statSync(lock).mtimeMs>720000) rmSync(lock);
  } catch {}
  try {writeFileSync(lock,'',{flag:'wx',mode:0o600});}catch{return false;}
  try{
    const base=runtime.codex,active=selectedCodex(runtime),old=version(active.codex);
    const saved={...previous,checked:now,base};
    if(previous.base!==base) {delete saved.version;delete saved.app;}
    write(home,saved);
    const binary=process.platform==='darwin'&&newer(version(app),old) ? app : await fetchCli(home,old);
    if(!binary||!newer(version(binary),old)) return false;
    const next=version(binary);
    if(binary!==app && binary!==cli(join(tools(home),next))) throw Error('Codex 路径无效');
    verify({...runtime,codex:binary},root);
    write(home,{base,version:next,app:binary===app,checked:now});
    log('Worker Codex '+(old||'未知版本')+' → '+next+'，已通过隔离检查');
    return true;
  }catch{
    log('Worker Codex 暂未升级，保留现有版本，请核对 npm 连接及隔离检查');
    return false;
  }finally{rmSync(lock,{force:true});}
}

export function rejectedBeforeWork(events){
  return events.some(e=>e.type==='turn.failed' && /model_not_in_accessible_catalog|model_not_found/.test(e.error?.message||'')) &&
    events.every(e=>['thread.started','turn.started','turn.failed','error'].includes(e.type) ||
      e.type==='item.completed' && e.item?.type==='error');
}
