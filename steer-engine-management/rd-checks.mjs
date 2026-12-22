import {requiresIndentTest,recordIndentTest} from './rd-merge-guard.mjs';
import {verifiedReconcile} from './rd-reconcile.mjs';
// 由 Worker 决定可用验收项。任务只能交文件，不能指定宿主命令、依赖、URL、镜像或容器参数。
import {createHash,randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,realpath,unlink,writeFile} from 'node:fs/promises';
import {join,relative} from 'node:path';
import {renumberGuide,renamedInputs,verifiedRenumber} from './rd-renumber.mjs';
import {migrationGuide} from './rd-migrations.mjs';
import {usage,routes} from './rd-interactions.mjs';
import {captureGuide,prepareCaptures,validateCaptures} from './rd-captures.mjs';
export {validateCaptures};
import {checkBrowser,probeBrowser,maxHtml} from './rd-browser.mjs';
import {verificationStep} from './rd-frontend.mjs';
import {fieldUpdate} from './rd-field-proof.mjs';
import {checkJava,javaCheckSeconds,probeJava,sourceDigest,withJavaSlot} from './rd-java.mjs';
import {DeliveryError,git} from './development-github.mjs';
import {prototypeRequired,htmlRequired,qualityRules,frontendRecheckAllowed,captureStep} from './development-preflight.mjs';

export class EnvironmentUnavailable extends DeliveryError {}
const tools={checkBrowser,probeBrowser,checkJava,probeJava};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const invalid='请检查文件名、大小和工作区，不能读取链接或其他任务。';
const maxRuns=10;
// 每轮给容器回收（最多三次查询、强制移除）和回执共留一分钟。排队最多等前两轮。
const javaRoundSeconds=javaCheckSeconds+60;
const javaQueueMs=2*javaRoundSeconds*1000;
const javaProbeWait=1500;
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

function requestTool(prefix,browser,replay,guide){
  return `#!/bin/sh
set -eu
if [ "$#" = 1 ] && [ "$1" = --help ]; then
cat <<'STEER_HELP'
${browser?usage+guide+(replay?'\n文件名 --replay 编号 复测原失败路径。仅在参数有误时用 --correct 编号修正，不能减少原操作和断言。':''):'请提供本轮代码仓库的相对路径。'}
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
  if [ "$i" -ge ${browser?510:javaQueueMs/1000+javaRoundSeconds} ]; then echo '本次实测未完成，不能作为通过依据。'; exit 1; fi
  sleep 1
done
cat "$key.out"
head -n 1 "$key.out" | grep -Eq '^(通过|已截图) '
`;
}

// 只有同一派单、已校验的仓库和测试岗位具备 Java 实测能力时，才随工具加载节点规范。
export async function javaTestGuide(scope){
  const i=scope.input;
  if((i.config.stepType||i.config.type)!=='rd.verify'||i.javaStandards===false||
     i.config.skill!=null||i.effectiveSkill||i.skillAdvice)return false;
  return (await select(scope))?.verify===true;
}

export async function select(scope){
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
    const fixed=scope.repos.filter(r=>r.prototypeSet).map(r=>r.prefix+'/'+r.prototypeSet.entry);
    const html=input?.files.filter(f=>/\.html$/i.test(f.name))||[];
    if(fixed.length&&(html.length!==1||!fixed.includes(html[0].name)))
      throw new DeliveryError('评审交接缺少唯一的冻结原型入口');
    const file=html[0];
    const copy=file&&scope.readSet.files.find(f=>f.sha256===file.sha256&&f.local.endsWith('/'+event+'/'+file.name));
    const set=scope.repos.find(r=>r.prototypeSet&&r.prefix+'/'+r.prototypeSet.entry===file?.name)?.prototypeSet;
    if(set&&(!copy||set.pins[set.entry]!==file.sha256))throw new DeliveryError('评审副本与冻结入口摘要不一致');
    const review=copy&&{name:relative(scope.cwd,copy.local),sha256:file.sha256};
    return {kind:'browser',staticView:true,review};
  }
  // 自测、用例设计、执行测试和联调回归可以复测检出的代码。文档验证即使带了代码仓也不启用。
  const verify=verificationStep(i)&&i.githubDelivery===true&&!scope.inquiry&&
    i.quality?.version===1&&i.quality.kind!=='browser';
  if(!verify&&!(role==='rd.develop'&&[8,13].includes(key))&&!(role==='rd.review'&&key===32))return;
  let required=false;
  if(verify){
    // 沿用正式派单校验，缺失或不合规的到期项不能开启工具或被默认为可选。
    try{
      const rules=qualityRules(i);
      required=rules.kind==='java'||rules.due.some(d=>d.kind==='java');
    }catch{return;}
  }
  const codeReview=role==='rd.review'&&key===32;
  const event=i.previous?.[0]?.event;
  const changes=codeReview&&event&&scope.readSet?.index.find(row=>!row.draft&&row.event===event)?.files;
  // 仅使用本次送审事件已核对的代码清单。缺少依据时保留原有环境检查。
  const reviewed=new Set();
  for(const file of changes||[]){
    const repo=scope.repos.find(r=>r.kind==='code'&&file.name.startsWith(r.prefix+'/'));
    if(repo)reviewed.add(repo.prefix);
  }
  const repos=[];
  for(const r of scope.repos){
    if(r.kind!=='code')continue;
    const tracked=(await git(r,'ls-files','-z')).split('\0');
    if(requiresIndentTest(r)){
      if(!verify||!tracked.includes('pom.xml'))throw new DeliveryError('缩进合并需要可实测的 Java 工程');
      required=true;
    }
    if(!tracked.includes('pom.xml'))continue;
    if(reviewed.size&&!reviewed.has(r.prefix))continue;
    repos.push(r);
  }
  if(!repos.length)return;
  if(verify)return {kind:'java',repos,verify:true,required};
  return {kind:'java',repos,codeReview,reviewed};
}

function allowedHtml(name){
  return /^(?:docs|code|\.steer-input-[a-zA-Z0-9]+)\/.+\.html$/i.test(name)&&
    !/[\\\x00-\x1f]/.test(name)&&!name.split('/').some(p=>!p||p==='..'||p==='.');
}

const coverage='交互页面还需按 --steps 实测。请用 Tab 和 focus: 核对焦点，再用 Enter 或 Space 打开内页、提交或切换状态，最后核对预期结果。';

// 必须实际在同一条路径上用键盘操作，再核对操作后的页面。仅有次数或首页布局不足以证明交互通过。
function verifiedPath(path,result){
  if(path[0]!=='--steps')return false;
  const cases=routes(path.slice(1));
  const views=result.viewports;
  return cases.some(({steps},index)=>{
    const pair=views?.slice(index*2,index*2+2);
    if(!pair||pair.length!==2||!pair.every(v=>v.tabs>0&&v.focus>0&&v.assertions>=2&&v.keys>=2))return false;
    const tab=steps.findIndex(s=>s.op==='Tab'||s.op==='Shift+Tab');
    const focus=steps.findIndex((s,n)=>n>tab&&s.op==='focus');
    const action=steps.findIndex((s,n)=>n>focus&&['Enter','Space'].includes(s.op));
    return tab>=0&&focus>=0&&action>=0&&steps.some((s,n)=>n>action&&['focus','text','absent','enabled','disabled'].includes(s.op));
  });
}

// 领取连接关闭后不再启动预检。响应成功后连接同样会关闭，不能让它取消后续实际验收。
async function preflight(browser,drivers,worker,request){
  const budget=AbortSignal.timeout(browser?20000:35000);
  const signal=AbortSignal.any([worker,request,budget].filter(Boolean));
  const probe=browser?drivers.probeBrowser:drivers.probeJava;
  let ready,abort;
  const stopped=new Promise(resolve=>{
    abort=()=>resolve(null);
    signal.addEventListener('abort',abort,{once:true});
  });
  try{
    if(!signal.aborted){
      // 领取阶段只短暂排队。独占库忙时先做代码工作，真正测试仍排队和复核原件。
      const check=browser?probe({signal}):withJavaSlot(()=>probe({signal}),signal,javaProbeWait);
      ready=await Promise.race([check,stopped]);
    }
  }catch{ready=null;}
  finally{signal.removeEventListener('abort',abort);}
  if(signal.aborted)return fail(budget.aborted?'节点预检超时，请检查节点负载。':'本次环境检查已取消。');
  return ready;
}

export function lazyJava(plan,repos){
  return plan.kind==='java'&&!plan.verify&&!plan.codeReview&&repos.some(r=>r.kind==='code'&&!plan.repos.includes(r));
}

export async function prepareChecks(scope,job,{signal,drivers=tools}={}){
  const plan=await select(scope);
  if(!plan)return;
  const browser=plan.kind==='browser';
  // 可选工具只在调用时占用隔离数据库。驱动每次执行都会检查离线依赖和连接。
  // 混合仓开发按最终改件强制 Java 实测，避免未改服务时因预探测失败而无法接单。
  if(lazyJava(plan,scope.repos))plan.lazy=true;
  else if(!plan.verify||plan.required){
    const ready=await preflight(browser,drivers,signal,scope.adviserSignal);
    if(!browser&&ready?.code==='BUSY')plan.deferred=true;
    else if(!ready?.ok)throw new EnvironmentUnavailable('环境检查未通过。'+message(ready)+' 本轮未启动 AI。');
  }
  const session=new AbortController();
  const lifetime=AbortSignal.any([session.signal,AbortSignal.timeout(taskLife),...(signal?[signal]:[])]);
  const requestPrefix='.steer-verify-'+randomBytes(8).toString('hex');
  if(!browser&&!plan.verify){
    for(const repo of plan.repos){
      const developer=scope.draftWorker&&[8,13].includes(scope.input.config.key)&&
        scope.input.branchPolicy?.skill==='@role/steer-branch-management';
      const guide=await migrationGuide(repo,lifetime,developer);
      const move=await renumberGuide(scope,repo);
      lifetime.throwIfAborted();
      if(move)job.rule.prompt+='\n'+repo.prefix+' '+move;
      if(guide)job.rule.prompt+='\n'+repo.prefix+' '+guide;
    }
  }
  const captures=browser&&captureStep(scope.input)?await prepareCaptures(scope,plan,drivers,lifetime,regular,allowedHtml):null;
  const guide=captures?'\n'+captureGuide+(scope.input.captureRecheck?
    '本轮补验完成时必须同时交付真实改前、改后各一对双宽图及最终 HTML。缺少原件请如实交回未完成。':'')+'\n':'';
  const prompt=browser?
    '浏览器已在隔离环境中启动。运行 sh .steer-verify.sh "docs/实际仓库/实际文件.html"（替换为工作区内的真实相对路径）。'+
    guide+
    '基础检查只看首页与原生弹窗。先用 sh .steer-verify.sh --help 读用法。交付的每份 HTML 都需实测，修改后重测。'+
    '有跳转、内页、表单、搜索或键盘要求时，务必在同一轮用 --steps 跑主路径和异常路径，检查真实 Tab、Shift+Tab、Enter、焦点、禁用跳过及预期页面。'+
    '例如 sh .steer-verify.sh "实际路径.html" --steps Tab "focus:查看" Enter "text:详情" "click:返回" "text:列表"。替换为实际控件。'+
    '每条路径在 1280×800 和 375×667 的新页面执行，每步检查布局、滚动和遮挡。路径间用 --case 分隔。表单正常状态可先加 online，离线用 offline，二者仅模拟联网标志。'+
    '路径写错请按错误提示用 --correct 编号在同一轮修正重测，不要把工具用法问题当成缺环境。只在原型阶段核验演练，真实业务联调留给对应步骤。'+
    (plan.staticView?'管理台禁用脚本，原型首屏须有可见的静态内容。':'')+
    (plan.review?'本轮评审原型相对路径为 '+JSON.stringify(plan.review.name)+'。发现问题请按评审规则列入 blockers。':'')+
    '弹窗优先用 aria-controls 关联。需先进入页面或已有弹窗依赖业务按钮时，在路径后依次追加最多三个带引号的按钮无障碍名称（优先 aria-label），最后一个打开弹窗。不要把未测的业务动作称为通过。':
    plan.verify?
    (plan.required?'本轮要求 Java 实测，请依次验证以下仓库。':'涉及后端验证时可按需选用 Java 实测。')+
    plan.repos.map(r=>'sh .steer-verify.sh "'+r.prefix+'"').join('、')+
    '。使用 JDK 21、离线 Maven 和临时 PostgreSQL。只测本轮检出原件（含已合并的内容），不得修改源码或测试。'+
    '逐个等待结果。未执行或失败不得写通过，离线测试不能替代真实联调、真机或实盘。':
    (plan.lazy?'混合仓按实际 Java 改件启动隔离测试，尚未预检。':plan.deferred?'独立 PostgreSQL 正忙，尚未预检。先核对代码，实际测试时自动排队。':'JDK 21、离线 Maven 和独立 PostgreSQL 已就绪。')+
    '在工作区执行 '+plan.repos.map(r=>'sh .steer-verify.sh "'+r.prefix+'"').join(' 或 ')+
    '，只传实际仓库相对目录。验收器忙时会自动排队，等待结束仍占用不扣次数。等待脚本给出结果，勿重复启动。'+
    '交付变更前每个改动的 Java 仓库都需通过，修改后请再测。'+
    (frontendRecheckAllowed(scope.input)?'原版复验时需在本轮逐仓执行以上所有 Java 核验，版本不变也须全部通过。':'');
  if(plan.deferred)job.rule.prompt+='\n隔离库占用不是测试失败。等待验收工具返回结果，不要重复派单或因排队交回。即使只提交评审报告，给出通过结论前也必须跑本轮原件。';
  job.rule.prompt+='\n'+prompt+' 在本轮工作区根目录串行运行。验收器在沙箱外隔离执行，不能凭本地 which 结果判断缺少工具。'+
    '不访问系统浏览器、Docker、本机凭据或外部环境。'+
    (plan.codeReview?'审查涉及 Java 的改动时，复测本轮原件。环境就绪不代表实测通过。已发起实测就要核对结果，'+
      '失败时复现问题并通过 gate.blockers 退回责任岗位，或说明环境缺口。不得只交报告忽略失败。':
      plan.verify?'复现实现缺陷请按本轮质量规则填 blocked 交回开发修复。':'实测报错请在本轮修正，仍有缺口才填 blocked。');
  if(scope.repairAgent)job.rule.prompt+='\n本轮请把验收当成开发的一部分。先列出全部可验证场景，实测失败后定位原因、改正、复测，最多三轮，'+
    '同样错误不原样重复。保留可用成果，未完成时在本轮清单中列出待核验文件。不能省略测试或自行通过审批。'+
    '必测项未完成或实测失败时，将 outcome 填 blocked 并交回本轮清单。漏测或缺少最终版本记录时说明“尚未完成实测”和待补项，'+
    '仅当节点已实测最终版本并返回失败时，才写“实测未通过”和具体错误。'+
    '这类实测结果由 Steer 按草稿处理，勿用原生“没跑成”或 later 另约重复执行。需要本人决定时仍用 needs_input。'+
    (browser?coverage:'仅可在原有范围内修正代码和用例，迁移编号冲突先查明基线，不得改写已有迁移或动真实数据库。');
  await writeFile(join(scope.cwd,'.steer-verify.sh'),requestTool(requestPrefix,browser,scope.repairAgent,guide),{flag:'wx',mode:0o400});
  const evidence=new Map(),attempts=new Map(),failures=new Map();
  const originalOnly=plan.verify||plan.codeReview;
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
      const required=scope.requiredPaths?.get(name);
      if(scope.repairAgent&&path[0]==='--replay'){
        const saved=path.length===2&&[...(required?.values()||[])].find(row=>String(row.number)===path[1]);
        if(!saved)return fail('未找到该文件对应的复测编号。');
        path=saved.path;
      }
      const correcting=path[0]==='--correct';
      const correction=correcting?path.splice(0,2)[1]:undefined;
      const mode=path[0]==='--steps'?'steps':path.length?'dialog':'basic';
      const id=sha(JSON.stringify(path));
      const replaced=correcting&&[...state.failed].find(([,v])=>v.mode===mode&&String(v.number)===correction);
      if(correcting&&!replaced)return fail('请核对要修正的检查编号和检查类型。');
      const original=replaced&&required?.get(replaced[0]);
      if(original){
        // 修正路径必须保留原操作、顺序和断言。只允许更正控件、输入或预期值的拼写。
        const op=x=>x.split(':',1)[0];
        if(id!==replaced[0]&&required.has(id))return fail('该路径已单独记录，不能合并原失败用例。');
        if(original.path.length!==path.length||mode==='steps'&&original.path.some((x,n)=>op(x)!==op(path[n])))
          return fail('不能删除或替换原路径的操作与断言。');
      }
      const result=await drivers.checkBrowser(bytes.toString('utf8'),{signal:lifetime,path,staticView:plan.staticView});
      // 同版本的各条路径独立记账。参数错误可明确替换原路径，重扫首页或其他路径不能覆盖失败。
      if(original){
        if(!result.ok&&!result.repairable)return fail('修正路径无效，原操作仍须复测。');
        required.delete(replaced[0]);
        required.set(id,{path,number:original.number,corrected:true});
      }
      if(replaced)state.failed.delete(replaced[0]);
      if(!result.ok){
        state.records.delete(id);
        failures.set(name,{hash,summary:message(result),repairable:result.repairable===true});
        const number=required?.get(id)?.number||state.failed.get(id)?.number||count;
        if(scope.repairAgent&&result.repairable){
          scope.requiredPaths??=new Map();
          if(!scope.requiredPaths.has(name))scope.requiredPaths.set(name,new Map());
          if(!required?.has(id))scope.requiredPaths.get(name).set(id,{path,number});
        }
        if(mode==='basic')return result;
        state.failed.set(id,{mode,number});
        return fail(message(result)+' 请修正后重跑。若操作参数有误，改正时在文件名后加 --correct '+number+'。');
      }
      state.failed.delete(id);
      if(state.failed.size){
        const {number}=state.failed.values().next().value;
        return fail('仍有未通过的检查（第 '+number+' 次），请重跑原路径。若操作参数有误，在文件名后加 --correct '+number+' 再提供修正后的路径。');
      }
      const exercised=scope.repairAgent&&verifiedPath(path,result);
      state.records.set(id,{mode,summary:message(result),exercised});
      state.interactive||=result.viewports?.some(v=>v.interactive);
      const records=[...state.records.values()];
      if(scope.repairAgent&&state.interactive&&!records.some(r=>r.exercised)){
        failures.set(name,{hash,summary:coverage,repairable:true,missing:true});
        return fail(coverage);
      }
      const outstanding=required&&[...required].find(([key])=>!state.records.has(key));
      if(outstanding){
        const note='尚需对最终文件执行 --replay '+outstanding[1].number+' 复测原失败路径。';
        failures.set(name,{hash,summary:note,repairable:true,missing:true});
        return {ok:true,summary:note+message(result)};
      }
      failures.delete(name);
      const summaries=['steps','dialog','basic'].map(key=>records.findLast(r=>r.mode===key)?.summary).filter(Boolean);
      if(required?.size){
        const amended=[...required.values()].filter(p=>p.corrected).length;
        summaries.unshift('复测原失败路径 '+required.size+' 条，修正参数 '+amended+' 条。');
      }
      evidence.set(name,{hash,summary:summaries.join(' ').slice(0,300),scenarios:[...state.records.keys()]});
      return result;
    }
    const repo=plan.repos.find(r=>r.prefix===name);
    if(path.length||!repo||repo.dir!==join(scope.cwd,name)||await realpath(repo.dir)!==repo.dir)return fail(invalid);
    const result=await withJavaSlot(()=>drivers.checkJava(repo.dir,
      {signal:lifetime,...(repo.migrationBase?{migrationRepo:repo}:{})}),lifetime,javaQueueMs);
    // 未取得独占环境不算一次实测。保留之前的失败定位，不让占用变成一次伪造的成功。
    if(result.code==='BUSY'){
      count--;
      if(!failures.has(name))failures.set(name,{summary:message(result),repairable:false});
      return result;
    }
    if(originalOnly&&result.ok&&(!(result.files instanceof Map)||!sameInputs(scope,repo,[],{files:result.files}))){
      const summary='实测文件与本轮检出内容不一致，请复测原件。';
      failures.set(name,{summary,missing:true});
      return fail(summary);
    }
    if(result.ok&&result.files instanceof Map){
      failures.delete(name);
      evidence.set(name,{files:result.files,summary:message(result)});
    }else{
      failures.set(name,{summary:message(result),repairable:!!result.sourceDigest,sourceDigest:result.sourceDigest});
    }
    return result;
  }
  // 不向沙箱开放网络或宿主文件句柄。请求和结果只能位于这轮工作区的固定根目录。
  const request=join(scope.cwd,requestPrefix+'.ask');
  async function handle(){
    if(inFlight||lifetime.aborted)return;
    inFlight=true;
    try{
      const raw=await regular(request,65536).catch(()=>null);
      if(!raw||lifetime.aborted)return;
      await unlink(request);
      const [id,name,...path]=raw.toString('utf8').split('\n');
      if(!/^[1-9][0-9]{0,9}$/.test(id)||!name||path.pop()!==''||path.length>107)return;
      // 截图独立计次。不得增加或清空正式实测、复测、失败和返工凭据。
      if(browser&&path.includes('--capture')){
        const shot=captures?await captures.run(name,path):fail('仅本轮原型设计岗位可用截图工具。');
        if(lifetime.aborted)return;
        const reply=shot.ok?'已截图 '+shot.summary+'\n'+JSON.stringify(shot.files):'未截图 '+message(shot);
        await writeFile(join(scope.cwd,requestPrefix+'.'+id+'.out'),reply+'\n',{flag:'wx',mode:0o400});
        return;
      }
      evidence.delete(name);
      if(originalOnly&&!failures.has(name)&&plan.repos.some(repo=>repo.prefix===name))
        failures.set(name,{summary:'未取得完整实测结果。',missing:true});
      last=await run(name,path).catch(()=>fail(invalid));
      if(lifetime.aborted)return;
      const update=plan.verify&&last.ok?await fieldUpdate(scope,lifetime):'';
      if(lifetime.aborted)return;
      await writeFile(join(scope.cwd,requestPrefix+'.'+id+'.out'),(last.ok?'通过 ':last.code==='BUSY'?'未执行 ':'未通过 ')+message(last)+'\n'+update,
        {flag:'wx',mode:0o400});
    }catch{/* 不信任沙箱回传的文件，输出失败不放宽交付检查。 */}
    finally{inFlight=false;}
  }
  const timer=setInterval(handle,400);
  timer.unref();
  lifetime.addEventListener('abort',()=>clearInterval(timer),{once:true});
  if(lifetime.aborted)clearInterval(timer);
  return {plan,evidence,failures,captures:captures?.records,close:()=>session.abort(),last:()=>last};
}

// 核验的是最终归档字节。缓存、忽略文件和未提交的临时修改不能替代即将交付的版本。
function sameInputs(scope,repo,files,proof){
  if(!scope.originalFiles||!(proof?.files?.size||proof?.sourceDigest))return false;
  const expected=new Map(),prefix=repo.prefix+'/';
  for(const [path,hash] of scope.originalFiles){
    if(!path.startsWith(prefix))continue;
    const name=path.slice(prefix.length);
    if(!name.split('/').some(x=>x.startsWith('.')||['target','node_modules','dist','coverage'].includes(x)))expected.set(name,hash);
  }
  renamedInputs(repo,expected,files);
  for(const f of files)if(f.name.startsWith(prefix))expected.set(f.name.slice(prefix.length),f.sha256);
  if(proof.sourceDigest)return sourceDigest(expected)===proof.sourceDigest;
  return expected.size===proof.files.size&&[...expected].every(([name,hash])=>proof.files.get(name)===hash);
}

export function validateChecks(scope,initial,blocked,allowRepair=false){
  validateCaptures(scope,initial);
  const check=scope.verification;
  if(!check)return;
  const {plan,evidence,failures}=check;
  // 原版复验没有改动文件，仍须逐仓核对本轮节点的实际输入与通过记录。
  const recheck=plan.kind==='java'&&frontendRecheckAllowed(scope.input)&&initial.outcome==='completed'&&
    JSON.parse(initial.evidence).implementation==='rechecked';
  const results=[],failed=[],missing=[];
  // 业务未完成与实测结果分开。只使用最终交付字节对应的节点证据，不把模型的说明当作测试错误。
  delete initial.checks;
  const requireProof=(valid,record,failure)=>{
    if(valid)results.push(record.summary);
    else if(failure&&!failure.missing)failed.push(failure.summary);
    else missing.push(failure?.summary||'最终文件缺少对应的实测结果，请用节点验收工具验证最新内容。');
  };
  if(plan.kind==='browser'){
    const verify=({name,sha256})=>{
      const record=evidence.get(name),failure=failures?.get(name);
      requireProof(record?.hash===sha256,record,failure?.hash===sha256?failure:null);
    };
    if(plan.review){
      let gate;
      try{gate=JSON.parse(initial.evidence)?.gate;}catch{/* 非结构化结论不能跳过实测 */}
      const findings=Array.isArray(gate?.blockers)&&gate.blockers.length>0;
      if(!findings&&!gate?.question)verify(plan.review);
    }
    for(const name of scope.requiredPaths?.keys()||[]){
      if(!initial.files.some(f=>f.name===name))requireProof(false);
    }
    const html=initial.files.filter(f=>/\.html$/i.test(f.name));
    if(!blocked&&prototypeRequired(scope.input)&&!html.length)missing.push(htmlRequired);
    for(const f of html)verify(f);
  }else{
    for(const r of plan.repos){
      const changed=initial.files.some(f=>f.name.startsWith(r.prefix+'/')&&scope.originalFiles?.get(f.name)!==f.sha256);
      const record=evidence.get(r.prefix),failure=failures?.get(r.prefix);
      if(recheck){
        requireProof(!changed&&sameInputs(scope,r,[],record),record,sameInputs(scope,r,[],failure)?failure:null);
        continue;
      }
      if(plan.verify){
        // 验证岗位通常只交报告。已用的工具仍须校验原件，不能靠省略代码清单消除失败。
        if(!plan.required&&!record&&!failure)continue;
        const valid=!changed&&sameInputs(scope,r,[],record);
        recordIndentTest(r,valid&&!blocked);
        requireProof(valid,record,sameInputs(scope,r,[],failure)?failure:null);
        continue;
      }
      if(!changed){
        // 审查报告不覆盖已发起的实测。明确阻断可交回开发，未涉及的仓库不凭环境就绪写通过。
        if(plan.codeReview&&(plan.deferred||record||failure||plan.reviewed?.has(r.prefix))){
          let blockedReview=false;
          try{
            const gate=JSON.parse(initial.evidence)?.gate;
            blockedReview=Array.isArray(gate?.blockers)&&gate.blockers.length>0;
          }catch{ /* 没有审查阻断证据不能略过实测。 */ }
          if(!blockedReview)requireProof(sameInputs(scope,r,[],record),record,sameInputs(scope,r,[],failure)?failure:null);
        }
        continue;
      }
      const valid=sameInputs(scope,r,initial.files,record);
      verifiedRenumber(r,valid&&!blocked);
      verifiedReconcile(r,valid&&!blocked);
      requireProof(valid,record,sameInputs(scope,r,initial.files,failure)?failure:null);
    }
  }
  const issue=failed.length||missing.length;
  if(!issue&&!results.length)return;
  const summary=[...new Set(failed.length?failed:missing.length?missing:results)].join(' ').slice(0,300);
  if(issue&&!blocked){
    const tip=(failed.length?'实测未通过。':'尚未完成实测。')+summary;
    if(!allowRepair)throw new DeliveryError(tip);
    // 交付前重算状态，交接记录、台账与仓库都保持未完成。模型的完成声明不能盖过实测。
    initial.outcome='blocked';
    initial.summary=tip;
    initial.evidence=tip;
  }
  initial.checks={kind:plan.kind,passed:!issue,summary,...(!failed.length&&missing.length&&{missing:true}),
    restored:!!scope.restored,saved:false};
}

// 只有协调器实际加密保存的文件才有资格重新派工。未提交清单、过期结果和环境故障不能伪装成测试失败。
export function markRepair(scope,initial){
  const check=scope.verification;
  if(!scope.repairAgent||!scope.savedFiles?.size||!check||initial.outcome!=='blocked'||!initial.checks?.saved)return;
  const {plan,evidence,failures}=check;
  const files=[...scope.savedFiles].map(([name,sha256])=>({name,sha256}));
  const pending=[];
  let checkedChange=false;
  if(plan.kind==='browser'){
    for(const {name,sha256} of files){
      if(!/\.html$/i.test(name))continue;
      if(evidence.get(name)?.hash===sha256){
        checkedChange||=initial.files?.some(f=>f.name===name&&f.sha256===sha256);
        continue;
      }
      const failure=failures.get(name);
      if(failure&&!failure.repairable)return;
      pending.push({failure:failure?.hash===sha256?failure:null});
    }
  }else{
    for(const repo of plan.repos){
      const name=repo.prefix;
      if(!files.some(f=>f.name.startsWith(name+'/')))continue;
      if(sameInputs(scope,repo,files,evidence.get(name))){
        checkedChange||=initial.files&&sameInputs(scope,repo,initial.files,evidence.get(name));
        continue;
      }
      const failure=failures.get(name);
      if(failure&&!failure.repairable)return;
      pending.push({failure:sameInputs(scope,repo,files,failure)?failure:null});
    }
  }
  const kind=plan.kind;
  // 原用例全过仍可能遗漏场景。仅接续已实测、已交付清单、同一轮加密保存的实际改动。
  // 不从模型内容中取命令、收件人或修复指纹。已有失败优先沿用原路径和原始诊断。
  if(!pending.length){
    if(!checkedChange||!scope.input.quality||!initial.quality?.items.some(i=>i.status==='OPEN'&&i.kind===kind))return;
    pending.push({failure:{missing:true,summary:kind==='browser'?'请补齐本轮遗漏的原型场景，实测桌面和窄屏全部相关路径。':
      '请补齐本轮遗漏的 Java 测试场景，复测最终源码。'}});
  }
  const missing=kind==='browser'?'请实测最终原型的桌面和窄屏布局，交互页面还需用键盘验证操作后的内容。':
    '请用节点工具复测最终源码和修改过的 Java 仓库。';
  const summary=[...new Set(pending.map(p=>p.failure?.summary||missing))].join(' ').slice(0,300);
  const repairCode=pending.some(p=>p.failure&&!p.failure.missing)?'TEST_FAILED':'TEST_MISSING';
  // 不将文件名、草稿正文、工具参数或用户输入传出节点。症状相同的重复错误由平台升级处理。
  const fingerprint=sha(JSON.stringify([kind,repairCode,summary]));
  Object.assign(initial.checks,{kind,passed:false,repairCode,fingerprint,summary});
  if(repairCode==='TEST_MISSING')initial.checks.missing=true;
  else delete initial.checks.missing;
}
