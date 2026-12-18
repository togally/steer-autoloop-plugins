// 由 Worker 决定可用验收项。任务只能交文件，不能指定宿主命令、依赖、URL、镜像或容器参数。
import {createHash,randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,realpath,unlink,writeFile} from 'node:fs/promises';
import {join,relative} from 'node:path';
import {usage} from './rd-interactions.mjs';
import {checkBrowser,probeBrowser,maxHtml} from './rd-browser.mjs';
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

function requestTool(prefix,browser){
  return `#!/bin/sh
set -eu
if [ "$#" = 1 ] && [ "$1" = --help ]; then
cat <<'STEER_HELP'
${browser?usage:'请提供本轮代码仓库的相对路径。'}
STEER_HELP
exit 0
fi
test "$#" -ge 1 && test "$#" -le 108 || { echo '请用 --help 核对参数数量。'; exit 2; }
for arg do
  case "$arg" in *'
'*) echo '每一步请使用独立的单行参数。'; exit 2;; esac
done
key=${prefix}.$$
umask 077
set -C
printf '%s\\n' "$$" "$@" > "$key.tmp"
trap 'rm -f "$key.tmp" "$key.out"' EXIT
test "$(wc -c < "$key.tmp")" -le 65536 || { echo '参数超过 64 KiB。'; exit 2; }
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
  if(role==='rd.design'&&[58,3,53,54].includes(key))return {kind:'browser',staticView:key!==58};
  if(['rd.plan','rd.review'].includes(role)&&key===52){
    // 评审即使只交报告，也要实测服务端指定的上游原型。只认同一交接事件的只读副本。
    const event=i.previous?.[0]?.event;
    const input=scope.readSet?.index.find(row=>!row.draft&&row.event===event);
    const file=input?.files.find(f=>/\.html$/i.test(f.name));
    const copy=file&&scope.readSet.files.find(f=>f.sha256===file.sha256&&f.local.endsWith('/'+event+'/'+file.name));
    const review=copy&&{name:relative(scope.cwd,copy.local),sha256:file.sha256};
    return {kind:'browser',staticView:true,review};
  }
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
    '基础检查只看首页与原生弹窗。先用 sh .steer-verify.sh --help 读用法。交付的每份 HTML 都需实测，修改后重测。'+
    '有跳转、内页、表单、搜索或键盘要求时，务必在同一轮用 --steps 跑主路径和异常路径，检查真实 Tab、Shift+Tab、Enter、焦点、禁用跳过及预期页面。'+
    '例如 sh .steer-verify.sh "实际路径.html" --steps Tab "focus:查看" Enter "text:详情" "click:返回" "text:列表"。替换为实际控件。'+
    '每条路径在 1280×800 和 375×667 的新页面执行，每步检查布局、滚动和遮挡。路径间用 --case 分隔。表单正常状态可先加 online，离线用 offline，二者仅模拟联网标志。'+
    '路径写错请按错误提示用 --correct 编号在同一轮修正重测，不要把工具用法问题当成缺环境。只在原型阶段核验演练，真实业务联调留给对应步骤。'+
    (plan.staticView?'管理台禁用脚本，原型首屏须有可见的静态内容。':'')+
    (plan.review?'本轮评审原型相对路径为 '+JSON.stringify(plan.review.name)+'。发现问题请按评审规则列入 blockers。':'')+
    '弹窗优先用 aria-controls 关联。需先进入页面或已有弹窗依赖业务按钮时，在路径后依次追加最多三个带引号的按钮无障碍名称（优先 aria-label），最后一个打开弹窗。不要把未测的业务动作称为通过。':
    'JDK 21、离线 Maven 和独立 PostgreSQL 已就绪。在工作区执行 '+plan.repos.map(r=>'sh .steer-verify.sh "'+r.prefix+'"').join(' 或 ')+
    '，只传实际仓库相对目录。会复制当前源码运行测试，可能需要数分钟。交付变更前每个改动的 Java 仓库都需通过，修改后请再测。';
  job.rule.prompt+='\n'+prompt+' 在本轮工作区根目录串行运行。验收器在沙箱外隔离执行，不能凭本地 which 结果判断缺少工具。'+
    '不访问系统浏览器、Docker、本机凭据或外部环境。实测报错请在本轮修正，仍有缺口才填 blocked。';
  await writeFile(join(scope.cwd,'.steer-verify.sh'),requestTool(token,browser),{flag:'wx',mode:0o400});
  const evidence=new Map(),attempts=new Map();
  let count=0,inFlight=false,last;
  async function run(name,path){
    if(++count>(browser?24:maxRuns))return fail('本轮验收次数已用完，请保留未完成成果。');
    if(browser){
      if(!allowedHtml(name))return fail(invalid);
      const bytes=await regular(join(scope.cwd,name),maxHtml).catch(()=>null);
      if(!bytes)return fail('请检查原型必须是本轮工作区内的普通 HTML 文件，大小不超过 12 MiB。');
      const hash=sha(bytes);
      const key=hash+'/'+name;
      const state=attempts.get(key)||{records:new Map(),failed:new Map()};
      attempts.set(key,state);
      const correcting=path[0]==='--correct';
      const correction=correcting?path.splice(0,2)[1]:undefined;
      const mode=path[0]==='--steps'?'steps':path.length?'dialog':'basic';
      const id=sha(JSON.stringify(path));
      const replaced=correcting&&[...state.failed].find(([,v])=>v.mode===mode&&String(v.number)===correction);
      if(correcting&&!replaced)return fail('请核对要修正的检查编号和检查类型。');
      const result=await drivers.checkBrowser(bytes.toString('utf8'),{signal:lifetime,path,staticView:plan.staticView});
      // 同版本的各条路径独立记账。参数错误可明确替换原路径，重扫首页或其他路径不能覆盖失败。
      if(replaced)state.failed.delete(replaced[0]);
      if(!result.ok){
        if(mode==='basic')return result;
        const number=state.failed.get(id)?.number||count;
        state.failed.set(id,{mode,number});
        return fail(message(result)+' 请修正后重跑。若操作参数有误，改正时在文件名后加 --correct '+number+'。');
      }
      state.failed.delete(id);
      if(state.failed.size){
        const {number}=state.failed.values().next().value;
        return fail('仍有未通过的检查（第 '+number+' 次），请重跑原路径。若操作参数有误，在文件名后加 --correct '+number+' 再提供修正后的路径。');
      }
      state.records.set(id,{mode,summary:message(result)});
      const records=[...state.records.values()];
      const summaries=['steps','dialog','basic'].map(key=>records.findLast(r=>r.mode===key)?.summary).filter(Boolean);
      evidence.set(name,{hash,summary:summaries.join(' ').slice(0,300),scenarios:[...state.records.keys()]});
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
      const raw=await regular(request,65536).catch(()=>null);
      if(!raw||lifetime.aborted)return;
      await unlink(request);
      const [id,name,...path]=raw.toString('utf8').split('\n');
      if(!/^[1-9][0-9]{0,9}$/.test(id)||!name||path.pop()!==''||path.length>107)return;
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
    if(plan.review){
      let gate;
      try{gate=JSON.parse(initial.evidence)?.gate;}catch{/* 非结构化结论不能跳过实测 */}
      const findings=Array.isArray(gate?.blockers)&&gate.blockers.length>0;
      if(!findings&&!gate?.question){
        const record=evidence.get(plan.review.name);
        requireProof(record?.hash===plan.review.sha256,record);
      }
    }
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
