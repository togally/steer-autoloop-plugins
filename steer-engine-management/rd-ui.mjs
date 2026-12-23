// 仅供开发现场排错。页面由任务生成，离线结果永不进入正式验收。独立实测复读不接受页面输入。
import {randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {link,lstat,open,realpath,unlink} from 'node:fs/promises';
import {basename,dirname,join} from 'node:path';
import {checkBrowser,maxHtml} from './rd-browser.mjs';
import {nodeRequest,toolCommand} from './rd-request.mjs';
import {routes,usage} from './rd-interactions.mjs';
import {verificationStep} from './rd-frontend.mjs';
import {fieldUpdate,fieldInstructions} from './rd-field-proof.mjs';

const page='.steer-ui.html',maxRequest=65536,maxRuns=16;
const invalid='请核对工作区根的 .steer-ui.html，须为非空、无链接的 UTF-8 单文件，最多 12 MiB。';
const help='用法 sh .steer-ui.sh --steps Tab "focus:查看" Enter "text:详情"\n'+
  usage.split('\n').slice(1,8).join('\n');

// 与正式检查分开。调用者只能给出按键和断言，不能传文件、脚本、URL、浏览器参数或执行器。
function requestScript(token,field,node){
  const description=help+(field?'\n--field 单独复读本版独立实测回执，不执行浏览器操作。':'');
  if(node)return nodeRequest({token,help:description,seconds:90,ui:true,field});
  return `#!/bin/sh
set -eu
if [ "$#" = 1 ] && [ "$1" = --help ]; then
cat <<'STEER_HELP'
${description}
STEER_HELP
exit 0
fi
if [ "$#" -ge 2 ] && [ "$#" -le 105 ] && [ "$1" = --steps ]; then
  mode=steps
${field?'elif [ "$#" = 1 ] && [ "$1" = --field ]; then mode=field':''}
else
  echo '请用 --help 核对参数。'
  exit 2
fi
for arg do
  case "$arg" in *'
'*) echo '每个参数限一行。'; exit 2;; esac
done
umask 077
set -C
key=${token}.$$
trap 'unlink "$key.tmp" 2>/dev/null || :; unlink "$key.out" 2>/dev/null || :' EXIT
printf '%s\\n' "$$" "$@" > "$key.tmp"
test "$(wc -c < "$key.tmp")" -le ${maxRequest} || { echo '操作参数过长。'; exit 2; }
mv "$key.tmp" ${token}.ask
i=0
while [ ! -s "$key.out" ]; do
  i=$((i+1))
  if [ "$i" -ge 90 ] || [ ! -f .steer-ui.sh ]; then echo '离线自测未完成。'; exit 1; fi
  sleep 1
done
test ! -L "$key.out" && test -f "$key.out" || exit 1
cat "$key.out"
if [ "$mode" = field ]; then
  grep -q '^独立实测回执' "$key.out"
else
  grep -q '^离线自测通过 ' "$key.out"
fi
`;
}

function codeRoot(cwd,repo){
  return repo.kind==='code'&&/^code\/[\w-]+\/[\w-][\w.-]*$/.test(repo.prefix)&&repo.dir===join(cwd,repo.prefix);
}

// 后端仅在携带复审事件、需要回到后续审查且工作区含界面工程时使用同一离线工具。
function backendRework(i){
  return i.config.key===8&&Number.isSafeInteger(i.step)&&i.step>=0&&
    Number.isSafeInteger(i.returnToReview)&&i.returnToReview>i.step&&
    typeof i.codeReviewEvent==='string'&&/^[1-9]\d{0,18}$/.test(i.codeReviewEvent);
}

async function hasWebProject({repos,cwd}){
  for(const repo of repos){
    if(!codeRoot(cwd,repo))continue;
    const path=join(repo.dir,'package.json');
    try{
      if(await realpath(path)===path&&(await lstat(path)).isFile())return true;
    }catch{/* 无清单的仓库不提供界面环境。 */}
  }
  return false;
}

// 只接受正式审查或有父事件的复审，不给答疑、重放或交付类任务额外能力。
function codeInspection(i){
  const c=i.config,r=i.review;
  return i.codeReview===1&&c.key===32&&(c.stepType||c.type)==='rd.review'&&
    i.branchPolicy?.skill==='@role/steer-branch-management'&&i.codeDelivery==null&&
    i.returnToReview==null&&!i.inquiry&&(r==null||r.mode==='verify'&&!r.userInquiry&&
      typeof r.parent==='string'&&/^[1-9]\d{0,18}$/.test(r.parent));
}

function allowed(scope,job){
  const i=scope?.input,c=i?.config;
  if(!scope?.draftWorker||!i?.handoff||i.githubDelivery!==true||i.authorizedAction!==false||
    i.documentationDelivery!=null||i.quality?.documentScope||
    i.authorization||i.kickoff||i.analysis||i.migration||i.alignment||i.deliveryOnly||
    i.readOnly||i.rerunOf||i.repair||scope.inquiry||!c||typeof job?.rule?.prompt!=='string'||
    !['edit','full'].includes(job.agent?.access))return false;
  const type=c.stepType||c.type;
  const develop=type==='rd.develop'&&(c.key===24||backendRework(i))&&i.codeDelivery===1&&i.branchPolicy?.skill==='@role/steer-branch-management';
  if(i.codeReview!=null||i.review!=null){
    if(!codeInspection(i))return false;
  }else if(!develop&&!verificationStep(i))return false;
  const {task,cwd,baseDir}=scope;
  return task===i.task&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(task)&&
    /^round-[A-Za-z0-9]{6}$/.test(basename(dirname(cwd)))&&
    cwd===join(baseDir,'.steer-tasks',task,basename(dirname(cwd)),'workspace')&&
    scope.repos?.some(r=>codeRoot(cwd,r));
}

const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
// 只在已固定的工作区根读单个普通文件。打开前后复查类型、硬链接和身份，按上限读，拒绝中途替换。
async function readText(path,limit){
  const prior=await lstat(path);
  if(!prior.isFile()||prior.nlink!==1||!prior.size||prior.size>limit||await realpath(path)!==path)throw Error();
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const first=await file.stat();
    if(!same(first,prior)||first.nlink!==1||!first.isFile()||first.size!==prior.size)throw Error();
    const bytes=Buffer.alloc(first.size+1);
    const {bytesRead}=await file.read(bytes);
    const after=await file.stat();
    if(bytesRead!==first.size||after.size!==first.size||after.nlink!==1||after.ctimeMs!==first.ctimeMs||
       !same(after,await lstat(path)))throw Error();
    return new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,bytesRead));
  }finally{await file.close();}
}

async function inspect(cwd,args,signal){
  if(args.shift()!=='--steps'||args.pop()!=='')return '仅接受 --steps 和逐项操作参数。';
  try{routes(args);}catch{return '请用 --help 核对操作名、参数与数量。';}
  const html=await readText(join(cwd,page),maxHtml).catch(()=>null);
  if(!html?.trim()||html.includes('\0'))return invalid;
  signal.throwIfAborted();
  return checkBrowser(html,{signal:AbortSignal.any([signal,AbortSignal.timeout(80000)]),
    path:['--steps',...args],staticView:false});
}

// 准备或使用辅助工具失败都不影响接单及正式检查。任何时候都不执行仓库中的工具或构建脚本。
export async function prepareUi(scope,job,{signal,node=process.platform==='win32'}={}){
  let root;
  try{
    if(signal?.aborted||!allowed(scope,job))return;
    root=await lstat(scope.cwd);
    if(!root.isDirectory()||await realpath(scope.cwd)!==scope.cwd)return;
    if((backendRework(scope.input)||codeInspection(scope.input))&&!await hasWebProject(scope))return;
  }catch{return;}
  const {cwd}=scope;
  const tool=node?'.steer-ui.mjs':'.steer-ui.sh',command=toolCommand('ui',node);
  const token='.steer-ui-'+randomBytes(12).toString('hex');
  const request=join(cwd,token+'.ask');
  const session=new AbortController();
  const created=new Map();
  const field=!!fieldInstructions(scope);
  let timer,expiry,pending,closing,count=0,reads=0,rejected=0;
  async function validRoot(){
    return same(root,await lstat(cwd))&&await realpath(cwd)===cwd;
  }
  async function create(path,text){
    if(!await validRoot())throw Error();
    // 先在本轮私有目录写完，再一次性公开结果。link 和 wx 一样拒绝覆盖已有文件或符号链接。
    const temp=join(dirname(cwd),'.ui-'+randomBytes(16).toString('hex'));
    const file=await open(temp,'wx',0o400);
    try{
      await file.writeFile(text);
      const stat=await file.stat();
      if(!await validRoot()||!same(stat,await lstat(temp)))throw Error();
      await link(temp,path);
      created.set(path,stat);
    }finally{
      await file.close();
      await unlink(temp);
    }
  }
  async function handle(){
    if(!await validRoot())return;
    const raw=await readText(request,maxRequest).catch(async error=>{
      if(error.code!=='ENOENT'&&await validRoot())await unlink(request).catch(()=>{});
    });
    if(!raw||session.signal.aborted)return;
    await unlink(request);
    const [id,...args]=raw.split('\n');
    if(!/^[1-9]\d{0,9}$/.test(id))return;
    // 同一只读通道单独取回宿主核验过的观察，不接受路径、参数或自报结果。
    if(field&&args.length===2&&args[0]==='--field'&&args[1]===''){
      if(++reads>2)rejected++;
      const note=reads<=2?await fieldUpdate(scope,session.signal,true):'本轮复读次数已用完。';
      if(!session.signal.aborted)await create(join(cwd,token+'.'+id+'.out'),note);
      return;
    }
    if(count>=maxRuns){
      rejected++;
      await create(join(cwd,token+'.'+id+'.out'),'离线自测次数已用完。\n');
      return;
    }
    count++;
    const result=await inspect(cwd,args,session.signal).catch(()=>null);
    if(session.signal.aborted)return;
    const update=result?.ok&&field?await fieldUpdate(scope,session.signal):'';
    if(session.signal.aborted)return;
    const prefix=result?.ok?'离线自测通过 ':'离线自测未通过 ';
    const note=typeof result==='string'?result:result?.summary||'未能完成隔离浏览器检查。';
    await create(join(cwd,token+'.'+id+'.out'),prefix+note.slice(0,300)+'\n本轮剩余 '+(maxRuns-count)+' 次。仅限合成页面，不能证明真实联调或正式验收。\n'+update);
  }
  function close(){
    if(closing)return closing;
    clearInterval(timer);
    clearTimeout(expiry);
    signal?.removeEventListener('abort',close);
    session.abort();
    closing=(async()=>{
      await pending;
      if(!await validRoot())return;
      for(const [path,stat] of created){
        try{if(same(stat,await lstat(path)))await unlink(path);}catch{/* 已由沙箱清理。 */}
      }
      await unlink(request).catch(()=>{});
    })().catch(()=>{});
    return closing;
  }
  try{
    await create(join(cwd,tool),requestScript(token,field,node));
    if(signal?.aborted){await close();return;}
    job.rule.prompt+='\n可选离线界面自测。仅在沙箱副本内从实际组件、合成数据和模拟宿主打包，内联全部 JS、CSS 和图标，'+
      '生成工作区根 .steer-ui.html（最多 12 MiB）。不访问网络、账号、存储或本机服务。不要启动浏览器。'+
      '在根目录执行 '+command+' --help，再串行运行 '+command+' --steps Tab "focus:查看" Enter "text:详情"（替换为实际操作）。'+
      '由节点隔离浏览器检查 1280×800 和 375×667，每轮最多 '+maxRuns+' 次。先核实构建成功，再合并路径自测，至少留两次给最终版。耗时和渲染次数须用页面内的明确断言核对，工具只返回断言结果。仅作离线排错，不能证明源码一致、真实联调或替代正式检查。不要交付该文件和工具。';
    if(backendRework(scope.input))job.rule.prompt+='\n后端复审涉及界面时，只读使用本轮前端组件，临时回放文件放在工作区根，不改前端仓库。'+
      '用隔离测试核对服务序列化结果，再离线回放。若只能使用相同字段和值的合成样本，须分别注明两段证据和差异，不得声称直连服务。';
    if(backendRework(scope.input)||codeInspection(scope.input))job.rule.prompt+=
      '跨端验证优先复用由服务测试逐字段核对序列化结果的固定样本，界面读取同一份样本。未覆盖字段和动态值单列，不能把手填提示当作服务回包。';
    if(codeInspection(scope.input))job.rule.prompt+='\n代码审查只读核对本轮检出原件，临时回放只用工作区根目录，禁止修改仓库。'+
      '已有确凿代码缺陷时，将本次评审按已完成交回，逐项填写 gate.blockers、对应 ownerKeys、复现依据和修复后应补的验证，不能判通过。'+
      '其他尚未实测的路径如实列作待复验，不因这些路径缺工具而搁置已确认的缺陷。确实无法作出评审判断时才报 blocked。';
    signal?.addEventListener('abort',close,{once:true});
    expiry=setTimeout(close,4*60*60*1000);
    expiry.unref();
    timer=setInterval(()=>{
      if(pending||session.signal.aborted)return;
      pending=handle().catch(()=>{}).finally(()=>{
        pending=undefined;
        // 两种预算彼此独立。用尽一项后只允许少量误调，防止不断创建响应文件。
        const exhausted=count>=maxRuns&&(!field||reads>=2);
        if((exhausted||rejected>=4)&&!session.signal.aborted){
          // 给最后一次调用留出取回结果的时间，此后不得再启动浏览器。
          clearInterval(timer);
          clearTimeout(expiry);
          expiry=setTimeout(close,3000);
          expiry.unref();
        }
      });
    },250);
    timer.unref();
    return {close};
  }catch{await close();}
}
