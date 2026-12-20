// 受阻半成品仅在本机、同一正式 Worker 会话下接续，不进入交接包、Git 索引或审批记录。
import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
import {constants as fs} from 'node:fs';
import {lstat,mkdir,open,realpath} from 'node:fs/promises';
import {basename,dirname,join} from 'node:path';
import {captureInputs as captureRound} from './branch-rounds.mjs';
import {changedFiles,DeliveryError,git,validate} from './development-github.mjs';
import {permitted,sourceForScan} from './development-preflight.mjs';

const state=Symbol('local work draft');
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const eventId=value=>typeof value==='string'&&/^[1-9]\d{0,18}$/.test(value);
const sha=data=>createHash('sha256').update(data).digest('hex');
const maxFile=1024*1024, maxBytes=4*maxFile, maxCount=120;
const skipped=summary=>({saved:false,restored:false,summary,count:0});
const invalid=()=>{throw new Error('草稿边界无效');};
const result=()=>skipped('未找到可安全接续的本机草稿，已保留本次检出的文件。');

// 只接受平台派单的不可变身份和来自实际连接的节点标识，严禁依据反馈、文件内容或标题寻找旧轮次。
function binding(scope,decisions=scope.input.userDecisions){
  const {input:i,repos,draftWorker:w,task,event,githubLogin}=scope;
  const {projectId,requirementId}=i.workDraft;
  const type=i.config.stepType||i.config.type;
  const develop=type==='rd.develop'&&[8,9,13,24].includes(i.config.key);
  const prototype=type==='rd.design'&&[58,3,53,54].includes(i.config.key);
  if((!develop&&!prototype)||i.githubDelivery!==true||i.deliveryOnly||i.kickoff||i.migration||i.analysis||
      i.authorizedAction!==false||i.alignment||i.authorization||i.branchPolicy?.skill!=='@role/steer-branch-management'||
      !uuid.test(projectId)||!(requirementId==='0'||eventId(requirementId))||!uuid.test(task)||task!==i.task||
      !eventId(event)||!Number.isSafeInteger(i.step)||i.step<0||!Number.isSafeInteger(i.attempt)||i.attempt<1||
      !eventId(w?.engineId)||BigInt(w.engineId)>9223372036854775807n||
      typeof w.clientId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(w.clientId)||
      typeof w.workerKey!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,159}$/.test(w.workerKey)||
      !i.target?.endsWith(' / '+w.workerKey)||
      !githubLogin||!repos?.length||repos.length!==i.repositories.length)invalid();
  validate(i.repositories);
  const pins=repos.map((r,n)=>{
    const row=i.repositories[n];
    if(r.kind!==row.kind||r.path!==row.path||r.branch!==row.branch||r.prefix!==r.kind+'/'+r.path||
      r.ref!=='refs/heads/steer/'+(i.branchPolicy.continuations?.[n]?.branchTask??i.branchPolicy.branchTask??task)+'/'+r.kind||
      r.tree||!/^[a-f0-9]{40}$/.test(r.before)||
      (r.remote!==''&&r.remote!==r.before)||
      r.dir!==join(scope.cwd,r.prefix)||dirname(r.meta)!==dirname(scope.cwd)||!/^git-[a-zA-Z0-9]{6}$/.test(basename(r.meta)))invalid();
    return [r.prefix,r.branch,r.ref,r.before,r.remote,r.method];
  });
  return sha(JSON.stringify([1,task,projectId,requirementId,i.step,i.config,i.target,i.title,i.goal,i.branch,i.baseline,
    i.agreedScenario,decisions,i.deliveryGoal,i.feedback??'',i.returnToReview,i.codeReviewEvent,i.branchPolicy.version,pins,
    w.engineId,w.workerKey,w.clientId,githubLogin,
    ...(i.documentationDelivery===1?['docs']:[]),
    ...(scope.repairAgent?[scope.repairAgent,i.review,i.turns,i.handoff.version,scope.skillHash]:[])]));
}

async function checkCheckout(scope,clean){
  const {cwd,task}=scope;
  if(basename(cwd)!=='workspace'||!/^round-[a-zA-Z0-9]{6}$/.test(basename(dirname(cwd)))||
      basename(dirname(dirname(cwd)))!==task||basename(dirname(dirname(dirname(cwd))))!=='.steer-tasks'||
      await realpath(cwd)!==cwd)invalid();
  for(const r of scope.repos){
    if(await realpath(r.dir)!==r.dir||await realpath(r.meta)!==r.meta||
        await git(r,'rev-parse','--verify','HEAD')!==r.before)invalid();
    await git(r,'diff-index','--cached','--quiet',r.before,'--');
  }
  if(clean&&(await changedFiles(scope)).length)invalid();
}

async function directory(path,create=false){
  if(create)await mkdir(path,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
  if(!(await lstat(path)).isDirectory()||await realpath(path)!==path)invalid();
}

async function regular(path,limit,privateFile=false){
  const info=await lstat(path);
  if(!info.isFile()||info.nlink!==1||info.size>limit||await realpath(path)!==path||
     privateFile&&((info.mode&0o077)!==0||info.uid!==process.getuid()))invalid();
  const handle=await open(path,fs.O_RDONLY|fs.O_NOFOLLOW|fs.O_NONBLOCK);
  try{
    const file=await handle.stat();
    if(file.ino!==info.ino||file.dev!==info.dev||file.nlink!==1||file.size!==info.size)invalid();
    const bytes=Buffer.alloc(file.size+1);
    const {bytesRead}=await handle.read(bytes,0,bytes.length,0);
    if(bytesRead!==file.size)invalid();
    return bytes.subarray(0,file.size);
  }finally{await handle.close();}
}

async function storage(home,create=false){
  await directory(home);
  const node=join(home,'steer-node'), dir=join(node,'work-drafts');
  await directory(node,create);
  await directory(dir,create);
  const info=await lstat(dir);
  if(info.uid!==process.getuid()||(info.mode&0o077)!==0)invalid();
  const path=join(dir,'.key');
  if(create){
    try{
      const handle=await open(path,'wx',0o600);
      try{await handle.writeFile(randomBytes(32));}finally{await handle.close();}
    }catch(e){if(e.code!=='EEXIST')throw e;}
  }
  const key=await regular(path,32,true);
  if(key.length!==32)invalid();
  return {dir,key};
}

// 原始快照仍用于只读校验和交付后的安全回收。草稿初始化失败不影响正常执行。
export async function captureInputs(scope){
  await captureRound(scope);
  delete scope[state];
  if(!scope.input.workDraft)return;
  try{
    const token=binding(scope);
    await checkCheckout(scope,true);
    await storage(scope.home,true);
    scope[state]={token,cwd:scope.cwd,event:scope.event,attempt:scope.input.attempt,source:scope.input.workDraft.resumeFrom,
      supplement:JSON.stringify(scope.input.workDraft.supplement)};
  }catch{/* 不符合边界的轮次禁止自动接续。 */}
}

const blockedPath=/(?:^|\/)(?:node_modules|dist|target|build|out|coverage|vendor|generated|cache|caches|__pycache__|DerivedData|Pods|tmp|temp|reports?|logs?)(?:\/|$)|(?:^|\/)(?:credentials?|secrets?|private|id_rsa|id_ed25519|application[.-]|config[.-]|steer-(?:progress|result|kickoff))|(?:secret|password|token|auth[-_]?key|api[-_]?key|credential|kubeconfig|keystore|\.min\.)/i;
const sensitive=/(?:Bearer\s+|Basic\s+[\w+/=]{12}|PRIVATE KEY|(?:password|passwd|secret|token|api[_-]?key|authorization|access[_-]?key|密码|密钥|令牌|口令)["']?\s*[=:：]|\/Users\/|\/home\/|sk-[\w-]{10}|gh[pousr]_[a-z0-9]{16}|github_pat_|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-|:\/\/[^\s/:]+:[^\s/]+@|eyJ[\w-]+\.eyJ[\w-]+\.)/i;
function eligible(scope,name){
  if(!permitted(name)||name.length>450)return false;
  const r=scope.repos.find(r=>name.startsWith(r.prefix+'/'));
  if(!r)return false;
  const file=name.slice(r.prefix.length+1);
  if(blockedPath.test(file)||!permitted(file))return false;
  if(scope.input.documentationDelivery===1)return r.kind==='docs'&&
    (/\.(?:md|txt|json)$/.test(file)||/^(?:scripts|tools)\/.*\.(?:mjs|py)$/.test(file));
  if([3,53,54,58].includes(scope.input.config.key))
    return /\.(?:html|css)$/.test(file)||r.kind==='docs'&&/\.(?:md|txt)$/.test(file)||
      r.kind==='code'&&/\.(?:tsx?|jsx?|mjs|vue|scss)$/.test(file);
  if(r.kind==='code'&&scope.input.config.key===9&&/(^|\/)project\.yml$/.test(file))return true;
  return r.kind==='code'&&/\.(?:java|tsx?|jsx?|mjs|swift|kt|kts|vue|scss|css|html|go|rs|py|rb|cpp|c|h|sql)$/.test(file);
}

function safeText(bytes,name=''){
  if(!bytes.length||bytes.length>maxFile||bytes.includes(0))return false;
  const text=bytes.toString('utf8');
  let scan=sourceForScan(name,text);
  if(name.startsWith('code/')&&name.endsWith('.java')){
    // 动态生成的随机标识和空的查找前缀没有包含实际令牌。仍扫描整份文件中的字面值。
    scan=scan.replace(/\b((?:String|var)\s+token)\s*=\s*UUID\.randomUUID\(\)\.toString\(\)/g,'$1')
      .replace(/("[A-Za-z0-9_-]*token):"\s*\+\s*token\b/g,'$1" + token');
  }
  return Buffer.from(text).equals(bytes)&&!sensitive.test(scan);
}

// 认证数据还包括本次来源事件和轮次。使用其他草稿、错配身份或修改密文都无法解密。
const aad=(token,event,attempt)=>Buffer.from(JSON.stringify([token,event,attempt]));
const pathFor=(dir,event)=>join(dir,event+'.draft');
function prepared(home,scope){
  const s=scope[state];
  if(!s||scope.home!==home||scope.event!==s.event||scope.input.attempt!==s.attempt||
      scope.input.workDraft.resumeFrom!==s.source||JSON.stringify(scope.input.workDraft.supplement)!==s.supplement||
      scope.cwd!==s.cwd||binding(scope)!==s.token)invalid();
  return s;
}

export async function saveWorkDraft(home,scope,preparing){
  if(!scope?.input?.workDraft)return skipped('');
  try{
    const {token,event,attempt}=prepared(home,scope);
    await checkCheckout(scope,false);
    const names=[...new Set(await changedFiles(scope))].sort();
    const files=[];
    let total=0;
    for(const name of names){
      if(files.length>=maxCount||total>=maxBytes)break;
      if(!eligible(scope,name))continue;
      try{
        const bytes=await regular(join(scope.cwd,name),Math.min(maxFile,maxBytes-total));
        if(!safeText(bytes,name)||scope.originalFiles?.get(name)===sha(bytes))continue;
        files.push([name,bytes.toString('base64')]);
        total+=bytes.length;
      }catch{/* 已删除的文件、链接或超限文件只留在原工作区，不生成删除指令。 */}
    }
    if(!files.length)return skipped('没有可接续的源码或原型草稿。');
    const {dir,key}=await storage(home);
    const nonce=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',key,nonce);
    cipher.setAAD(aad(token,event,attempt));
    // 失败路径仅随已验证的同一份 HTML 草稿加密。路径不完整或包含敏感数据时只存文件，不发自动修复信号。
    const paths=[];
    for(const [name,entries] of scope.requiredPaths||[]){
      for(const {path,corrected} of entries.values())paths.push({name,path,corrected});
    }
    const raw=Buffer.from(JSON.stringify(paths));
    const complete=paths.length<=12&&raw.length<=32768&&safeText(raw)&&
      paths.every(p=>files.some(([name])=>name===p.name));
    const omitted=names.length-files.length;
    const draft=omitted||paths.length&&complete?{files,omitted,...(paths.length&&complete?{paths}:{})}:files;
    const body=Buffer.concat([cipher.update(JSON.stringify(draft)),cipher.final()]);
    preparing?.throwIfAborted();
    const handle=await open(pathFor(dir,event),'wx',0o600);
    try{await handle.writeFile(Buffer.concat([nonce,cipher.getAuthTag(),body]));}finally{await handle.close();}
    // 只有确实写入同一草稿的变更，才可作为后续自动返工的依据。摘要不进入任务回执。
    if(scope.repairAgent&&complete&&files.length===names.length)scope.savedFiles=new Map(files.map(([name,b64])=>[name,sha(Buffer.from(b64,'base64'))]));
    return {saved:true,count:files.length,omitted,summary:'本机已保留 '+files.length+' 个未完成文件，未推送。'};
  }catch{return skipped('本轮草稿未保存，请核对原工作区。');}
}

async function preflight(scope,files){
  if(!Array.isArray(files)||!files.length||files.length>maxCount)invalid();
  const plan=[],seen=new Set(),added=new Map();
  let total=0;
  for(const [name,data] of files){
    if(!eligible(scope,name)||seen.has(name))invalid();
    seen.add(name);
    const bytes=Buffer.from(data,'base64');
    total+=bytes.length;
    if(total>maxBytes||!safeText(bytes,name))invalid();
    const path=join(scope.cwd,name);
    const info=await lstat(path).catch(e=>{if(e.code!=='ENOENT')throw e;});
    const original=scope.originalFiles?.get(name);
    const r=scope.repos.find(r=>name.startsWith(r.prefix+'/'));
    const relative=name.slice(r.prefix.length+1);
    if(info){
      // 大仓库或无关联的符号链接可能阻止整轮回收快照。仅在 Git 能逐字节核对原文件时接续。
      const current=await regular(path,maxFile);
      if(scope.originalFiles){
        if(!original||sha(current)!==original)invalid();
      }else{
        const entry=await git(r,'ls-tree','-z',r.before,'--',relative);
        const blob=createHash('sha1').update('blob '+current.length+'\0').update(current).digest('hex');
        if(!['100644','100755'].some(mode=>entry===mode+' blob '+blob+'\t'+relative+'\0'))invalid();
      }
    }else{
      if(original)invalid();
      if(!added.has(r))added.set(r,[]);
      added.get(r).push(relative);
    }
    plan.push({path,name,bytes,info});
  }
  // 受阻时即便修改过 .gitignore，也要按干净检出的规则核对新增文件。
  for(const [r,names] of added)if(await git(r,'check-ignore','--',...names))invalid();
  return plan;
}

async function apply(scope,{path,name,bytes,info}){
  let folder=scope.cwd;
  for(const part of name.split('/').slice(0,-1)){
    folder=join(folder,part);
    await directory(folder,true);
  }
  const handle=await open(path,info?fs.O_RDWR|fs.O_NOFOLLOW|fs.O_NONBLOCK:'wx',0o600);
  try{
    if(info){
      const current=await handle.stat();
      if(current.ino!==info.ino||current.dev!==info.dev||current.nlink!==1||current.size!==info.size||
          current.mtimeMs!==info.mtimeMs||current.ctimeMs!==info.ctimeMs)invalid();
    }
    await handle.writeFile(bytes);
    if(info)await handle.truncate(bytes.length);
  }finally{await handle.close();}
}

// 只能由服务端已核验的补充操作指定来源。沿用原意见前缀验证旧草稿，之后保存时绑定全部新意见。
// 允许紧邻的空轮没有生成文件，不能搜索磁盘、猜测事件号或忽略版本校验。
function draftOrigin(scope,source,attempt,token){
  const {workDraft,config,userDecisions,codeDelivery,repair,returnToReview}=scope.input;
  const prior=workDraft.supplement;
  if(prior===undefined)return {id:source,round:attempt-1,token};
  if(!prior||codeDelivery!==1||(config.stepType||config.type)!=='rd.develop'||repair||returnToReview!=null||
      !eventId(prior.event)||!Number.isSafeInteger(prior.attempt)||prior.attempt<1||
      !(prior.attempt===attempt-1&&prior.event===source||
        prior.attempt===attempt-2&&BigInt(prior.event)<BigInt(source))||
      !Number.isSafeInteger(prior.priorCount)||prior.priorCount<0||!Array.isArray(userDecisions)||
      prior.priorCount!==userDecisions.length-1||!userDecisions.every(note=>typeof note==='string'&&note.trim()))invalid();
  const previous=prior.priorCount?userDecisions.slice(0,prior.priorCount):undefined;
  return {id:prior.event,round:prior.attempt,token:binding(scope,previous===undefined?null:previous)};
}

export async function restoreWorkDraft(home,scope){
  const source=scope?.input?.workDraft?.resumeFrom;
  if(source===undefined)return skipped('');
  let plan,paths,omitted;
  try{
    const {token,event,attempt}=prepared(home,scope);
    if(!eventId(source)||BigInt(source)>=BigInt(event)||attempt<2||
      scope.input.handoff?.resumeFrom&&scope.input.handoff.resumeFrom!==source)invalid();
    const {dir,key}=await storage(home);
    const origin=draftOrigin(scope,source,attempt,token);
    const bytes=await regular(pathFor(dir,origin.id),6*maxFile,true);
    const cipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
    cipher.setAuthTag(bytes.subarray(12,28));
    cipher.setAAD(aad(origin.token,origin.id,origin.round));
    const draft=JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)),cipher.final()]));
    const files=Array.isArray(draft)?draft:draft.files;
    paths=draft.paths;
    omitted=draft.omitted??0;
    if(!Number.isSafeInteger(omitted)||omitted<0)invalid();
    await checkCheckout(scope,true);
    plan=await preflight(scope,files);
    if(paths&&(!scope.repairAgent||!Array.isArray(paths)||paths.length>12||!paths.every(p=>
      Array.isArray(p.path)&&p.path.length<=107&&p.path.every(arg=>typeof arg==='string')&&
      plan.some(f=>f.name===p.name&&f.name.endsWith('.html')))))invalid();
  }catch{return result();}
  try{
    for(const entry of plan)await apply(scope,entry);
  }catch{
    throw new DeliveryError('草稿接续时工作区变化，已停止本轮，未推送。');
  }
  if(paths){
    scope.requiredPaths=new Map();
    for(const [i,{name,path,corrected}] of paths.entries()){
      if(!scope.requiredPaths.has(name))scope.requiredPaths.set(name,new Map());
      scope.requiredPaths.get(name).set(sha(JSON.stringify(path)),{path,number:101+i,corrected});
    }
  }
  if(scope.repairAgent&&['SPECIALIST','LEAD'].includes(scope.input.repair?.phase)){
    // 仅向同一执行器提供已经通过路径、敏感数据和密文校验的有限片段，不给诊断进程工作区访问权。
    const first=file=>/\.(html|java)$/.test(file.name)?0:1;
    const files=plan.sort((a,b)=>first(a)-first(b)).slice(0,12);
    let remaining=8000;
    scope.repairFiles=files.map(({name,bytes},i)=>{
      const content=bytes.toString('utf8').slice(0,Math.floor(remaining/(files.length-i)));
      remaining-=content.length;
      return {name,content};
    });
  }
  return {restored:true,count:plan.length,summary:'已恢复本机 '+plan.length+' 个未完成文件，仍需核对并验证。'+
    (omitted?'另有 '+omitted+' 个变动因文件类型、安全检查或容量限制未随草稿恢复。核对依赖和编译结果，补齐缺失的实现和测试，不得降低验收标准。':'')+
    (scope.input.workDraft.supplement?'按最新补充逐项复查原草稿，修正冲突，切勿把已恢复文件当作已经完成。':'')};
}
