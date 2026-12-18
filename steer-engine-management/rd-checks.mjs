// 由 Worker 决定可用验收项。任务只能交文件，不能指定宿主命令、依赖、URL、镜像或容器参数。
import {createHash,randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,realpath,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {checkBrowser,probeBrowser} from './rd-browser.mjs';
import {checkJava,probeJava} from './rd-java.mjs';
import {DeliveryError,git} from './development-github.mjs';

export class EnvironmentUnavailable extends DeliveryError {}
const tools={checkBrowser,probeBrowser,checkJava,probeJava};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const invalid='请检查文件名、大小和工作区，不能读取链接或其他任务。';
const maxRuns=10;
const message=result=>String(result?.summary||'工具未返回可核验的结果。').slice(0,300);
const fail=summary=>({ok:false,summary});
const taskLife=4*60*60*1000;

// 最终依据保存在协调器进程内。模型在工作区写入的结果、脚本和日志均不能作为通过凭据。
async function regular(path,limit){
  const info=await lstat(path);
  if(!info.isFile()||info.nlink!==1||!info.size||info.size>limit||await realpath(path)!==path)throw Error();
  const fd=await open(path,constants.O_NOFOLLOW|constants.O_RDONLY|constants.O_NONBLOCK);
  try{
    const actual=await fd.stat();
    if(!actual.isFile()||actual.dev!==info.dev||actual.ino!==info.ino||actual.nlink!==1)throw Error();
    const data=Buffer.alloc(info.size+1);
    if((await fd.read(data)).bytesRead!==info.size)throw Error();
    return data.subarray(0,info.size);
  }finally{await fd.close();}
}

function requestTool(prefix){
  return `#!/bin/sh
set -eu
test "$#" -ge 1 && test "$#" -le 4 || { echo '请传入相对路径，原型可再附一至三个按钮名'; exit 2; }
key=${prefix}.$$
umask 077
set -C
printf '%s\\n' "$$" "$@" > "$key.tmp"
trap 'rm -f "$key.tmp" "$key.out"' EXIT
mv "$key.tmp" ${prefix}.ask
i=0
while [ ! -s "$key.out" ]; do
  i=$((i+1))
  if [ "$i" -ge 510 ]; then echo '本次实测未完成，不能作为通过依据。'; exit 1; fi
  sleep 1
done
cat "$key.out"
grep -q '^通过 ' "$key.out"
`;
}

async function select(scope){
  const i=scope.input;
  if(!scope.repos?.length||!i.handoff||!i.githubDelivery||i.kickoff||i.migration||i.analysis||
     i.authorizedAction||i.deliveryOnly||i.alignment)return;
  const {key,type,stepType}=i.config;
  const role=stepType||type;
  if((role==='rd.design'&&[58,3,53,54].includes(key))||(role==='rd.plan'&&key===52))return {kind:'browser'};
  if(!((role==='rd.develop'&&[8,13].includes(key))||(role==='rd.review'&&key===32)))return;
  const repos=[];
  for(const r of scope.repos){
    if(r.kind!=='code')continue;
    const tracked=(await git(r,'ls-files','-z')).split('\0');
    if(tracked.includes('pom.xml'))repos.push(r);
  }
  if(repos.length)return {kind:'java',repos};
}

function allowedHtml(name){
  return /^(?:docs|code|\.steer-input-[a-zA-Z0-9]+)\/.+\.html$/i.test(name)&&
    !/[\\\x00-\x1f]/.test(name)&&!name.split('/').some(p=>!p||p==='..'||p==='.');
}

export async function prepareChecks(scope,job,{signal,drivers=tools}={}){
  const plan=await select(scope);
  if(!plan)return;
  const browser=plan.kind==='browser';
  const ready=await (browser?drivers.probeBrowser:drivers.probeJava)({signal}).catch(()=>null);
  if(!ready?.ok)throw new EnvironmentUnavailable('环境检查未通过。'+message(ready)+' 本轮未启动 AI。');
  const session=new AbortController();
  const lifetime=AbortSignal.any([session.signal,AbortSignal.timeout(taskLife),...(signal?[signal]:[])]);
  const token='.steer-verify-'+randomBytes(8).toString('hex');
  const prompt=browser?
    '浏览器已在隔离环境中启动。运行 sh .steer-verify.sh "docs/实际仓库/实际文件.html"（替换为工作区内的真实相对路径）。'+
    '它会用真实浏览器核对 1280×800、375×667 及能操作的弹窗。交付的每份 HTML 都需通过，修订后要再测。'+
    '弹窗优先用 aria-controls 关联。需先进入页面或已有弹窗依赖业务按钮时，在路径后依次追加最多三个带引号的按钮无障碍名称（优先 aria-label），最后一个打开弹窗。不要把未测的业务动作称为通过。':
    'JDK 21、离线 Maven 和独立 PostgreSQL 已就绪。在工作区执行 '+plan.repos.map(r=>'sh .steer-verify.sh "'+r.prefix+'"').join(' 或 ')+
    '，只传实际仓库相对目录。会复制当前源码运行测试，可能需要数分钟。交付变更前每个改动的 Java 仓库都需通过，修改后请再测。';
  job.rule.prompt+='\n'+prompt+' 在本轮工作区根目录串行运行。验收器在沙箱外隔离执行，不能凭本地 which 结果判断缺少工具。'+
    '不访问系统浏览器、Docker、本机凭据或外部环境。实测报错请在本轮修正，仍有缺口才填 blocked。';
  await writeFile(join(scope.cwd,'.steer-verify.sh'),requestTool(token),{flag:'wx',mode:0o400});
  const evidence=new Map();
  let count=0,inFlight=false,last;
  async function run(name,path){
    if(++count>maxRuns)return fail('本轮验收次数已用完，请保留未完成成果。');
    if(browser){
      if(!allowedHtml(name))return fail(invalid);
      const bytes=await regular(join(scope.cwd,name),1024*1024);
      const result=await drivers.checkBrowser(bytes.toString('utf8'),{signal:lifetime,path});
      if(result.ok)evidence.set(name,{hash:sha(bytes),summary:message(result)});
      return result;
    }
    const repo=plan.repos.find(r=>r.prefix===name);
    if(path.length||!repo||repo.dir!==join(scope.cwd,name)||await realpath(repo.dir)!==repo.dir)return fail(invalid);
    const result=await drivers.checkJava(repo.dir,{signal:lifetime});
    if(result.ok&&result.files instanceof Map)evidence.set(name,{files:result.files,summary:message(result)});
    return result;
  }
  // 不向沙箱开放网络或宿主文件句柄。请求和结果只能位于这轮工作区的固定根目录。
  const request=join(scope.cwd,token+'.ask');
  async function handle(){
    if(inFlight||lifetime.aborted)return;
    inFlight=true;
    try{
      const raw=await regular(request,2048).catch(()=>null);
      if(!raw||lifetime.aborted)return;
      await unlink(request);
      const [id,name,...path]=raw.toString('utf8').split('\n');
      if(!/^[1-9][0-9]{0,9}$/.test(id)||!name||path.pop()!==''||path.length>3)return;
      evidence.delete(name);
      last=await run(name,path).catch(()=>fail(invalid));
      if(lifetime.aborted)return;
      await writeFile(join(scope.cwd,token+'.'+id+'.out'),(last.ok?'通过 ':'未通过 ')+message(last)+'\n',
        {flag:'wx',mode:0o400});
    }catch{/* 不信任沙箱回传的文件，输出失败不放宽交付检查。 */}
    finally{inFlight=false;}
  }
  const timer=setInterval(handle,400);
  timer.unref();
  lifetime.addEventListener('abort',()=>clearInterval(timer),{once:true});
  if(lifetime.aborted)clearInterval(timer);
  return {plan,evidence,close:()=>session.abort(),last:()=>last};
}

// 核验的是最终归档字节。缓存、忽略文件和未提交的临时修改不能替代即将交付的版本。
function sameInputs(scope,repo,files,proof){
  if(!scope.originalFiles||!proof?.files?.size)return false;
  const expected=new Map(),prefix=repo.prefix+'/';
  for(const [path,hash] of scope.originalFiles){
    if(!path.startsWith(prefix))continue;
    const name=path.slice(prefix.length);
    if(!name.split('/').some(x=>x.startsWith('.')||['target','node_modules','dist','coverage'].includes(x)))expected.set(name,hash);
  }
  for(const f of files)if(f.name.startsWith(prefix))expected.set(f.name.slice(prefix.length),f.sha256);
  return expected.size===proof.files.size&&[...expected].every(([name,hash])=>proof.files.get(name)===hash);
}

export function validateChecks(scope,initial,blocked){
  const check=scope.verification;
  if(!check)return;
  const {plan,evidence}=check;
  const results=[];
  const requireProof=(valid,record)=>{
    if(!valid){
      if(blocked)return;
      const last=check.last();
      const tip=last&&!last.ok?message(last):'最终文件缺少对应的实测结果，请用节点验收工具验证最新内容。';
      throw new DeliveryError('实测未通过。'+tip);
    }
    results.push(record.summary);
  };
  if(plan.kind==='browser'){
    for(const f of initial.files.filter(f=>/\.html$/i.test(f.name))){
      const record=evidence.get(f.name);
      requireProof(record?.hash===f.sha256,record);
    }
  }else{
    for(const r of plan.repos){
      if(!initial.files.some(f=>f.name.startsWith(r.prefix+'/')&&scope.originalFiles?.get(f.name)!==f.sha256))continue;
      const record=evidence.get(r.prefix);
      requireProof(sameInputs(scope,r,initial.files,record),record);
    }
  }
  if(results.length||blocked){
    initial.checks={kind:plan.kind,passed:!blocked&&results.length>0,
      summary:blocked?(check.last()?.ok===false?message(check.last()):String(initial.summary||'本轮尚未完成。').slice(0,300)):
        results.length?[...new Set(results)].join(' ').slice(0,300):'本轮没有需要验证的变更。',
      restored:!!scope.restored,saved:false};
  }
}
