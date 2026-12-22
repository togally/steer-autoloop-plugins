import {spawnSync} from 'node:child_process';
// 沙箱内的预检只读当前工作区，不复制凭据、仓库地址或平台回执。最终交付仍由 Worker 独立核验。
import {createHash} from 'node:crypto';
import {lstatSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

export const permitted=name=>typeof name==='string'&&/^[\p{L}\p{N}_-][\p{L}\p{N}._ /-]*\.(?:md|txt|json|html|css|java|ts|jsx|js|mjs|tsx|sql|xml|go|py|rs|swift|kt|kts|vue|scss|sh|rb|c|cpp|h|yml|yaml|toml|properties|gradle|png|jpg|jpeg|webp|svg|docx|woff2)$/u.test(name)&&
  !name.includes('..')&&!name.includes('/.')&&!name.includes('//');
export const sensitive=/(?:Bearer\s+|PRIVATE[ ]KEY|(?:password|secret|api[_-]?key)\s*[=:]|\/Users\/|\/home\/|sk-[a-zA-Z0-9]{10})/i;

// 只识别 Java 源码中没有值的判空表达式。文档、路径、赋值和同一行里的其他内容照常检查。
export function sourceForScan(name,text){
  if(!name.startsWith('code/')||!name.endsWith('.java'))return text;
  return text.replace(/\b(password|secret|api_?key|token|authorization)[ \t]+==[ \t]+null(?=[ \t]*[?)&|;])/gi,'null');
}

// 不回显可疑内容。沙箱和最终送审使用相同规则，防止耗尽一轮后才知道第几项需要修正。
export const draftSensitive=/(?:Bearer\s+|Basic\s+[\w+/=]{12}|PRIVATE[ ]KEY|(?:password|passwd|secret|token|api[_-]?key|authorization|access[_-]?key|密码|密钥|令牌|口令)["']?\s*[=:：]|\/Users\/|\/home\/|sk-[\w-]{10}|gh[pousr]_[a-z0-9]{16}|github[_]pat_|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-|:\/\/[^\s/:]+:[^\s/]+@|eyJ[\w-]+\.eyJ[\w-]+\.)/i;
export function fileIssue(name,text,index,repos=[]){
  let scanned=sourceForScan(name,text);
  const entry=repos.some(r=>r.prototypeSet&&name===r.prefix+'/'+r.prototypeSet.entry);
  const source=repos.some(r=>r.prototypeSet?.assets.some(n=>name===r.prefix+'/'+n));
  if(source)scanned=scanned.replace(/passwor[d]:!0,range:!0/g,'');
  if(entry)scanned=scanned
    .replace(/passwor[d]:!0,range:!0|inputPasswor[d]:G,inputSearch:|aV[.]Passwor[d]=JB,aV[.]OTP=|passwor[d]:e[.]passwor[d](?=[,}])|(?:passwor[d]|axisSecret)=``(?=[,;})])|passwor[d]=[it][.]elements[.]passwor[d][.]value(?=[,;})])/g,'')
    .replace(/[/]users[/](?=`[+]|[{]id[}])/g,'');
  // 冻结入口内的主题组件使用变量、对象和解构绑定。保留引号字段及字面值检查。
  if(entry)scanned=scanned
    .replace(/token(?=:(?:[a-z_$][\w$]{0,3}(?:[.][\w$]+)*(?:[,}(]|=\{\})|\{|\(\)=>))/gi,'')
    .replace(/token(?==uuid4\(\)[.]hex,|:\\", a[.]get\()/g,'');
  const hit=sensitive.exec(scanned)||((entry||source)&&draftSensitive.exec(scanned));
  if(!hit)return '';
  const line=scanned.slice(0,hit.index).split('\n').length;
  return '清单第 '+(index+1)+' 项第 '+line+' 行含疑似凭据或私有路径，请核对并移除敏感内容后复验';
}

// 仅普通原型任务可以在根目录附上节点生成的离线图片。归档前另核实本轮内存凭据。
export const captureName=name=>typeof name==='string'&&/^steer-(?:before|after)-[0-9a-f]{16}-(?:1280x800|375x667)[.]png$/.test(name);
export function captureStep(input){
  const c=input?.config;
  return (c?.stepType||c?.type)==='rd.design'&&[3,53,54,58].includes(c.key)&&
    !!input.githubDelivery&&!!input.handoff&&!input.authorizedAction&&!input.analysis&&!input.kickoff&&
    !input.migration&&!input.alignment&&!input.deliveryOnly&&!input.documentationDelivery&&!input.quality?.documentScope;
}

// 报错只标清单序号，不将未经核验的路径或内容写入工作台。
export function manifestIssues(files,result,repos,handoff,documentation=false,captures=false){
  if(!Array.isArray(files)||!files.length||files.length>160)return ['清单须包含 1 至 160 项'];
  const seen=new Set(),issues=[];
  const fixed=repos.filter(r=>r.prototypeSet);
  if(fixed.length&&files.some(f=>typeof f?.name==='string'&&/\.html$/i.test(f.name)&&
      !fixed.some(r=>f.name===r.prefix+'/'+r.prototypeSet.entry)))issues.push('不能以独立页面代替历史入口');
  for(const {prefix,prototypeSet:set} of fixed){
    const paths=files.map(f=>f?.name).filter(n=>typeof n==='string'&&n.startsWith(prefix+'/')).map(n=>n.slice(prefix.length+1));
    if(paths.some(n=>/\.(html|js|css)$/i.test(n))&&(!paths.includes(set.entry)||
      paths.some(n=>/\.(html|js|css)$/i.test(n)&&n!==set.entry&&!set.assets.includes(n))))
      issues.push('请交付固定入口及其构建资源 '+set.entry);
  }
  for(const [index,entry] of files.entries()){
    const name=entry?.name, label='清单第 '+(index+1)+' 项';
    if(!permitted(name)){
      issues.push(label+'路径或格式不支持，纯文本资料可另存 .txt');
      continue;
    }
    const repo=repos.find(r=>name.startsWith(r.prefix+'/'));
    if(name===result||handoff&&name==='steer-progress.md'||seen.has(name)){
      issues.push(label+'重复或列入内部文件');
    }else if(!repo&&!/^[^/]+[.](?:md|txt|json)$/.test(name)&&!(captures&&captureName(name))){
      issues.push(label+'不在对应仓库目录');
    }else if(documentation&&repo?.kind==='code'){
      issues.push(label+'文档开发不能修改代码仓库');
    }else if(repo?.kind==='docs'&&!documentationAsset(name.slice(repo.prefix.length+1),documentation,repo.prototypeSet)
      ||repo?.kind==='code'&&/\.(md|docx)$/i.test(name)&&repos.some(r=>r.kind==='docs')){
      issues.push(label+'代码和文档交付目录不匹配');
    }
    seen.add(name);
  }
  return issues;
}

// 执行器跑完、文件核验通过和用户要的功能完成是三件事。旧清单只识别既有的首行约定。
export function deliveryOutcome(manifest,summary){
  const pending=[summary,manifest.summary].some(text=>typeof text==='string'&&/^待你处理[：:]/.test(text.trimStart()));
  if(!Object.hasOwn(manifest,'outcome'))return pending?'needs_input':undefined;
  if(!['completed','blocked','needs_input'].includes(manifest.outcome))
    throw Error('outcome 只能填 completed、blocked 或 needs_input');
  if(pending&&manifest.outcome==='completed')
    throw Error('首行待你处理与 completed 冲突，请如实标明未解决的事项');
  return manifest.outcome;
}

// 只有执行器明确说明无法开展本轮工作时才允许单独交回原因。不能根据旧版首行提示省去复审。
export const canReportBlock=input=>!input.authorizedAction&&!input.migration;
export const explicitBlock=manifest=>manifest.outcome==='blocked'||manifest.outcome==='needs_input';
export const missingSummary=summary=>typeof summary!=='string'||!summary.trim();

// 旧任务只提供对齐依据。候选起点可以不连续，不能用展示顺序推算下标。
export function restartChoices(input){
  const alignment=input.alignment;
  if(alignment==null)return;
  const {parent,options}=alignment;
  if(input.kickoff!==true||typeof parent!=='string'||!parent.trim()||parent.trim()===input.task||
      !Array.isArray(options)||!options.length||options.some(row=>
        !Number.isSafeInteger(row?.index)||row.index<0||typeof row.name!=='string'||!row.name.trim()))
    throw Error('旧任务对齐须独立派发只读沟通，并提供原任务和可选起点');
  const choices=options.map(row=>row.index);
  if(new Set(choices).size!==choices.length)throw Error('旧任务对齐的可选起点不能重复');
  return choices;
}

export function alignmentFileIssue(bytes){
  const text=bytes.toString('utf8');
  if(!text.trim()||text.length>1200||text.includes('\0')||!Buffer.from(text).equals(bytes))
    return '旧任务对齐只交付 1 至 1200 字的 UTF-8 纯文本短记录';
}

// 开工讨论只能交付独立的短记录。阻塞时也要保留可复核的原因，不要求编出方案。
export function kickoffIssue(manifest,outcome,choices){
  if(!Array.isArray(manifest.files)||manifest.files.length!==1||manifest.files[0]?.name!=='steer-kickoff.txt')
    return '沟通阶段只交付根目录 steer-kickoff.txt';
  if(!Object.hasOwn(manifest,'outcome'))return '开工沟通须显式填写 outcome，讨论样例完整时填 completed';
  if(missingSummary(manifest.summary))return '开工沟通须填写非空的 summary';
  if(outcome==='blocked'||outcome==='needs_input')return;
  if(outcome!=='completed')return '沟通样例未完成';
  let body;
  try{body=JSON.parse(manifest.evidence);}catch{return '请把沟通内容写成 evidence JSON 字符串';}
  const limits={scenario:260,reference:180,question:180};
  if(choices)Object.assign(limits,{reuse:180,reason:120});
  for(const [key,max] of Object.entries(limits)){
    const value=body?.[key];
    if(typeof value!=='string'||!value.trim()||value.length>max)return key+' 请填写 1 至 '+max+' 个字符';
  }
  if(choices&&(!Number.isSafeInteger(body.restart)||!choices.includes(body.restart)))
    return 'restart 须填写 alignment.options 中的一个整数 index，从 0 开始';
}

// 只有原型定稿需要交回可打开的 HTML。纯答疑沿用隔离记录，不触发交付或验收。
export function prototypeRequired(input){
  return input.config?.key===54&&(input.config.stepType||input.config.type)==='rd.design'&&
    !input.analysis&&!input.migration&&!input.kickoff&&!input.authorizedAction&&!input.alignment;
}

export const htmlRequired='请把定稿 .html 和所需资源列入本轮清单，未改动的原型也要列出并复测。';

export function inquiryIssue(manifest,count){
  if(manifest.files?.length!==1||manifest.files[0]?.name!=='steer-answer.txt')
    return '只读答疑只列一份根目录 steer-answer.txt';
  let body;
  try{body=JSON.parse(manifest.evidence);}catch{return '请在 evidence 中填写逐项答复的 JSON 字符串';}
  if(typeof body?.detail!=='string'||!body.detail.trim()||!Array.isArray(body.answers)||body.answers.length!==count||
    body.answers.some((v,n)=>v?.id!==n+1||!['已答复','待落实','未采纳'].includes(v.status)||
      typeof v.reply!=='string'||!v.reply.trim()||v.reply.length>600))
    return '只读答疑须填写 detail 和按原编号逐项回答的 answers，不能标为已修改';
}

// 复用交接校验的约束。历史文档的状态与当前被要求完成的工作分开记录。
export function resolutionIssue(manifest,count,feedback){
  const info=manifest.resolution;
  if(['request','change','basis'].some(k=>typeof info?.[k]!=='string'||info[k].trim().length<8||info[k].length>200)
      ||(info.request.trim()===feedback?.trim()&&info.request.trim().length<=20)
      ||!Array.isArray(info.open)||info.open.some(s=>typeof s!=='string'||!s.trim()))
    return '请结合问答说明实际诉求、正文差异、真实依据与未解决项';
  let body;
  try{body=JSON.parse(manifest.evidence)}catch{return '缺少结构化评审证据';}
  if(!Array.isArray(body?.answers)||body.answers.length!==count)return '答复数量与评审意见不匹配';
  if(info.open.length&&!body.answers.some(a=>a?.status==='待落实'))
    return '未解决的诉求需逐项说明并标记待落实。仅属于历史状态或范围外的限制请如实记入正文和依据，不得删除未解决的本轮要求';
}

// 报告、设计和目录下的说明文件均不能证明有实现。最终按 Git 索引中的实际差异复核。
export const implementationFile=name=>typeof name==='string'&&
  !/(^|\/)(?:docs?|reports?|tests?|__tests__|fixtures)(?:\/|$)/i.test(name)&&
  !/(?:Test\.java|Tests?\.swift|\.(?:test|spec)\.[jt]sx?)$/i.test(name)&&
  /\.(?:java|ts|jsx|js|mjs|tsx|sql|xml|go|py|rs|swift|kt|kts|vue|scss|sh|rb|c|cpp|h|yml|yaml|properties|gradle|html|css)$/i.test(name);

// 只在平台签发的文档开发步骤接收本地维护脚本，Worker 不会执行这些脚本。
export const documentationAsset=(name,documentation,set)=>set?.assets.includes(name)||/\.(md|txt|html|css|json|svg|png|jpe?g|webp|docx|woff2)$/i.test(name)||
  documentation===true&&/^(tools|scripts)\/.+\.(mjs|py)$/.test(name);
export const documentationFile=name=>typeof name==='string'&&name.endsWith('.md')&&
  !/(^|\/)(?:tools|scripts|reports?|templates?|evidence|logs?)(?:\/|$)/i.test(name)&&
  !/readme|index|summary|review|report|evidence|verify|changelog|template|目录|索引|首页|清单|说明|核对|报告|评审|复审|核验|验证记录|变更记录|模板|进度/i.test(name.split('/').at(-1));

// 标题、目录链接、占位符和格式变化不算正文。业务含义仍要由下游按需求审查。
export function documentationText(text){
  const body=text.replace(/<!--[\s\S]*?(?:-->|$)/g,'')
    .replace(/^[ \t]*(?:#|<|(?:TODO|TBD|待补充|待完善|待编写)(?:[ \t:：]|$)).*$/gim,'')
    .replace(/!?\[[^\]\[\n]*\]\([^()\n]*\)/g,'').replace(/[^\p{L}\p{N}]+/gu,'');
  return body.length>=16&&/\p{L}/u.test(body)?body:'';
}

// 与普通开发契约共用岗位和实测类型。不开放评审和专门的修复步骤。
const developerKinds=new Map([[8,'java'],[9,'general'],[24,'general']]);

// 仅使用主流程重新下发的冻结版本，历史摘要、岗位名称和用户补充不是复验授权。
// 允许同一步普通重试。评审指定返工、文档交付和需要实现或真实联调的问题仍走原流程。
export function frontendRecheckAllowed(i){
  const a=i.frontendRecheck,c=i.config,q=i.quality,heads=i.branchPolicy?.heads;
  const oid=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);
  const event=v=>typeof v==='string'&&/^[1-9]\d{0,18}$/.test(v);
  const chain=a?.successors===undefined?[]:a.successors;
  if(!a||!event(a.event)||!oid(a.head)||!Array.isArray(chain)||chain.length>12||
      chain.some(r=>!event(r?.event)||!oid(r.head)||!Number.isSafeInteger(r.step)||r.step<0||r.step===i.step)||
      new Set([a,...chain].map(r=>r.event)).size!==chain.length+1||
      new Set([a,...chain].map(r=>r.head)).size!==chain.length+1)return false;
  // 兼容旧版前端字段。其他岗位必须取得显式绑定本岗位的原版授权。
  const kind=developerKinds.get(c?.key);
  if(!kind||q?.kind!==kind||(a.roleKey!==c.key&&!(c.key===24&&a.roleKey===undefined)))return false;
  return Number.isSafeInteger(a.repository)&&
    a.repository>=0&&Array.isArray(i.repositories)&&i.repositories[a.repository]?.kind==='code'&&
    i.mode==='auto'&&Number.isSafeInteger(i.attempt)&&i.attempt>1&&Number.isSafeInteger(i.step)&&i.step>=0&&
    c.ask===false&&(c.stepType||c.type)==='rd.develop'&&i.codeDelivery===1&&i.documentationDelivery==null&&
    i.githubDelivery===true&&!!i.handoff&&i.authorizedAction===false&&!i.authorization&&!i.deliveryOnly&&
    !i.kickoff&&!i.analysis&&!i.alignment&&!i.readOnly&&!i.migration&&!i.codeReview&&!i.review&&
    !i.repair&&!i.rerunOf&&i.returnToReview==null&&i.branchPolicy?.skill==='@role/steer-branch-management'&&
    Array.isArray(heads)&&heads.length===i.repositories.length&&
    heads.every(pair=>Array.isArray(pair)&&pair.length===2&&pair.every(oid))&&heads[a.repository][1]===(chain.at(-1)||a).head&&
    q?.version===1&&q.development===true&&!q.documentScope&&!q.pairedChecks&&
    Array.isArray(q.due)&&q.due.length>0&&q.due.every(d=>(d?.kind==='general'||d?.kind===kind)&&!d.live&&!d.implementation&&
      !d.canTransfer&&!d.canSplit&&!d.pairedCheck&&!d.scheduled&&!d.scheduledReview&&!d.scheduledOptions);
}

export function implementationIssue(manifest,repos,correction,documentation=false,recheck=false){
  let body;
  try{body=JSON.parse(manifest.evidence)}catch{return '开发证据请使用 JSON 字符串';}
  if(!['implemented','blocked','notApplicable','rechecked'].includes(body?.implementation)||
     typeof body.detail!=='string'||body.detail.trim().length<8)return '请填写 implementation 和具体核验依据 detail';
  if(body.implementation==='rechecked'){
    if(!recheck||documentation||correction||manifest.outcome!=='completed')return '本轮未开放同岗原版复验';
    if(manifest.files?.length!==1||!/^[^/]+[.]txt$/.test(manifest.files[0]?.name))
      return '原版复验只交一份根目录 txt，改动实现时须按实际代码交付';
    return;
  }
  if(body.implementation==='notApplicable'&&correction)return '返工不得声明本岗位不涉及';
  if(documentation){
    if(body.implementation!=='implemented'||manifest.outcome!=='completed')
      return '文档开发必须实际交付正文并填 outcome=completed 和 implementation=implemented，无法完成时用 outcome=blocked 说明缺口';
    const targets=repos.filter(r=>manifest.files.some(f=>f.name.startsWith(r.prefix+'/')));
    if(targets.length!==1||targets[0].kind!=='docs')return '文档开发只允许交付一个文档仓库的实际修改';
    const prefix=targets[0].prefix+'/';
    if(!manifest.files.slice(0,4).some(f=>f.name.startsWith(prefix)&&documentationFile(f.name.slice(prefix.length))))
      return '请将本轮实际修改的 Markdown 正文列入清单前 4 项，不能只交说明、索引或工具';
    return;
  }
  if(body.implementation==='implemented'&&!manifest.files.some(f=>repos.some(r=>
    r.kind==='code'&&f.name.startsWith(r.prefix+'/')&&implementationFile(f.name.slice(r.prefix.length+1)))))
    return '请列出本轮代码实现文件，无法完成时填 blocked 并说明缺口';
}

// 交接去向由平台冻结。预检工具只需候选下标、类型和本轮待核对的编号，不含上游正文或操作权限。
// 原文档申请误派到客户端时，平台可要求原岗再查一次。只绑定一条旧问题，不豁免其他待办或指定返工。
function clientScopeCheck(input){
  const a=input.clientScopeReview;
  if(a===undefined)return false;
  const q=input.quality,policy=input.branchPolicy,c=input.config,pr=input.pullRequestReviews;
  const issue=q?.due?.[0],doc=pr?.items?.[0];
  const event=v=>typeof v==='string'&&/^[1-9][0-9]{0,18}$/.test(v);
  if(a?.version!==1||input.scopeCheckVersion!==1||!event(a.event)||policy?.sourceEvent!==a.event||
      policy.skill!=='@role/steer-branch-management'||!event(pr?.event)||BigInt(pr.event)>=BigInt(a.event)||
      pr.version!==1||!Array.isArray(pr.items)||pr.items.length!==1||!Number.isSafeInteger(doc?.index)||
      doc.base!=='develop'||input.repositories?.[doc.index]?.kind!=='docs'||input.repositories[doc.index].branch!=='develop'||
      !Array.isArray(policy.heads)||!Array.isArray(input.repositories)||policy.heads.length!==input.repositories.length||
      !policy.heads.every(pair=>Array.isArray(pair)&&pair.length===2&&pair[0]===pair[1]&&/^[0-9a-f]{40}$/.test(pair[0]))||
      input.mode!=='auto'||!Number.isSafeInteger(input.attempt)||input.attempt<2||input.feedback!==''||
      c?.key!==9||c.ask!==false||(c.stepType||c.type)!=='rd.develop'||input.codeDelivery!==1||
      input.githubDelivery!==true||input.authorizedAction!==false||input.retryStep!=null||input.readOnly||
      input.frontendRecheck||input.handoff?.resumeFrom||input.workDraft?.resumeFrom||!input.workDraft||
      q?.development!==true||q.kind!=='general'||q.pairedChecks||!Array.isArray(q.due)||q.due.length!==1||
      !issue||issue.kind!=='general'||issue.id!==a.id||issue.repairRetest||issue.live||issue.implementation||
      issue.canTransfer||issue.canSplit||issue.pairedCheck||issue.scheduled||issue.scheduledOptions||issue.scheduledReview)
    throw Error('客户端范围复核必须绑定原文档申请、未变动的受阻提交和同一条待核对记录');
  return true;
}

export function qualityRules(input){
  const clientScope=clientScopeCheck(input);
  const q=input.quality;
  if(q==null)return;
  const text=v=>typeof v==='string'&&v.trim();
  const qa=q.repairTargets;
  if(qa!==undefined&&(input.mode!=='auto'||!Array.isArray(qa)||!qa.length||qa.length>32||q.kind!=='general'||
      !Number.isSafeInteger(input.step)||input.config?.ask!==false||input.rerunOf||input.review||input.repair||
      input.returnToReview!=null||!Array.isArray(input.branchPolicy?.heads)||
      (input.config?.stepType||input.config?.type)!=='rd.verify'||![10,11,12,14,22,23].includes(input.config.key)||
      qa.some(t=>!Number.isSafeInteger(t?.step)||t.step<0||t.step>=input.step||!text(t.name))||
      new Set(qa.map(t=>t.step)).size!==qa.length))throw Error('测试返工目标不属于本轮允许的上游步骤');
  // 第三个复测编号占用一份常规容量，独立名额仍只有两个。
  const extra=Array.isArray(q.due)?q.due.filter(d=>d?.repairRetest===true).length:0;
  const capacity=8+Math.min(2,extra);
  const recheck=frontendRecheckAllowed(input);
  const distinct=q.newDefectOnly===true,extended=q.extendedRetest===true;
  if(extra>(extended?3:2)||extra&&!recheck&&((input.config?.stepType||input.config?.type)!=='rd.verify'||
      ![10,11,12,14,22,23].includes(input.config?.key)||q.kind!=='general'))
    throw Error('独立复测清单只能跟随原测试步骤');
  const design=q.design===true;
  const development=q.development===true;
  const kind=v=>['browser','java','general'].includes(v);
  if(!input.githubDelivery||!input.handoff||input.kickoff||input.alignment||input.authorizedAction||
      input.authorization||input.migration||input.analysis||input.deliveryOnly||input.codeReview||
      input.review?.mode==='verify'||q.version!==1||!Array.isArray(q.targets)||!Array.isArray(q.due)||
      q.kind!==undefined&&!kind(q.kind)||q.design!==undefined&&!design||
      design&&(q.kind!=='general'||(input.config?.stepType||input.config?.type)!=='rd.design'||
        ![5,6,7].includes(input.config?.key)||input.review||input.repair||input.returnToReview!=null||input.rerunOf)||
      q.development!==undefined&&(!development||design||input.codeDelivery!==1||input.documentationDelivery!=null||
        (input.config?.stepType||input.config?.type)!=='rd.develop'||!developerKinds.has(input.config?.key)||
        q.kind!==developerKinds.get(input.config.key)||input.review||input.repair||input.returnToReview!=null||input.rerunOf)||
      q.documentScope!==undefined&&(q.documentScope!==true||q.kind!=='general'||
        (input.config?.stepType||input.config?.type)!=='rd.verify'||![10,11,12,14,22,23].includes(input.config?.key)||
        input.review||input.repair||input.returnToReview!=null||input.rerunOf||input.codeDelivery!=null||
        input.documentationDelivery!=null||!input.repositories?.some(r=>r.kind==='docs')||
        !['@role/steer-branch-management','@role/steer-branch-integration'].includes(input.branchPolicy?.skill))||
      q.due.length>capacity||q.carry!=null&&typeof q.carry!=='string'||
      q.targets.some(t=>!Number.isSafeInteger(t?.step)||t.step<=input.step||!text(t.name)||!text(t.role)||!kind(t.kind)||
        t.integration!==undefined&&(!design&&!development||t.integration!==true||t.kind!=='general')||
        t.remaining!==undefined&&(!Number.isSafeInteger(t.remaining)||t.remaining<1||t.remaining>8))||
      new Set(q.targets.map(t=>t.step)).size!==q.targets.length||
      q.due.some(d=>!text(d?.id)||!text(d.title)||!text(d.action)||!kind(d.kind)||
        d.repairRetest!==undefined&&(d.repairRetest!==true||d.live||d.kind!=='general')||
        d.canSplit!==undefined&&(!design||d.canSplit!==true||d.live||d.kind!=='general')||
        d.canTransfer!==undefined&&(!development||d.canTransfer!==true||d.live||d.implementation||d.kind!=='general'||
          !text(d.evidence))||
        d.live!==undefined&&(d.live!==true||d.kind!=='general')||
        q.kind&&d.kind!=='general'&&d.kind!==q.kind)||
      new Set(q.due.map(d=>d.id)).size!==q.due.length)
    throw Error('本轮问题清单、步骤或交接范围不匹配，请核对派单');
  // 本轮是否有新额度由平台核对原驳回和前两次修复提交。节点只接受互斥的测试派单，不从清单申请权限。
  if(q.newDefectOnly!==undefined||q.extendedRetest!==undefined){
    const titles=q.due.filter(d=>d.repairRetest).map(d=>checkTitle(d.title));
    if(q.newDefectOnly!==undefined&&!distinct||q.extendedRetest!==undefined&&!extended||distinct===extended||
        input.mode!=='auto'||input.config?.ask!==false||input.authorizedAction!==false||
        !Number.isSafeInteger(input.step)||!Array.isArray(input.branchPolicy?.heads)||!input.branchPolicy.heads.length||
        input.readOnly||input.review||input.repair||input.rerunOf||input.returnToReview!=null||input.codeDelivery!=null||
        input.documentationDelivery!=null||input.branchPolicy.autoReconcile||input.mergeRepair||recheck||
        new Set(titles).size!==extra||distinct&&(!qa||extra!==2||q.due.length!==2)||extended&&(qa||extra!==3))
      throw Error('新增缺陷返工仅限原自动测试的两个不同复测项，第三项复测须保留三个原编号且不再退回');
  }
  // 不向沙箱预检复制项目文字。相同标题只能提示重复交接，不能据此合并或关闭两项测试。
  const reserved=(design||development)&&Array.isArray(q.scheduled)?q.scheduled
    .filter(t=>t?.live===true&&Number.isSafeInteger(t.step)&&t.step>input.step&&text(t.title))
    .slice(0,24).map(t=>checkTitle(t.title)):[];
  const local=q.pairedChecks,paired=q.due.filter(d=>d.pairedCheck);
  const verify=(input.config?.stepType||input.config?.type)==='rd.verify'&&!input.repair&&!input.review&&
    input.returnToReview==null&&!input.rerunOf&&q.kind==='general';
  if(local!==undefined&&(!verify||input.config.key!==10||!Array.isArray(local)||!local.length||
      local.length+q.due.length>capacity||local.some(t=>!text(t?.title)||!text(t.pairedWith)||t.live!==true||
        !Number.isInteger(t.step)||t.step<=input.step))||
      paired.some(d=>!verify||!d.live||![12,14,22,23].includes(input.config.key)||d.pairedCheck.pairedWith!==d.id||
        d.pairedCheck.step!==input.step||!text(d.pairedCheck.title)))throw Error('本轮关联核验与测试岗位不一致');
  const localKeys=local?.map(t=>titleDigest(t.title));
  const pairKeys=paired.map(d=>[d.id,titleDigest(d.title),titleDigest(d.pairedCheck.title)]);
  return {kind:q.kind,...(recheck&&{frontendRecheck:true}),...(clientScope&&{clientScope:true}),
    ...(distinct&&{newDefectOnly:true}),...(extended&&{extendedRetest:true}),
    ...(localKeys&&{localKeys}),...(paired.length&&{pairKeys}),...(reserved.length&&{reserved}),...(qa&&{repairTargets:qa.map(t=>t.step)}),...(design&&{design}),...(development&&{development}),
    targets:q.targets.map(({step,kind,remaining=8,integration})=>({step,kind,remaining,...(integration&&{integration})})),
    due:q.due.map(({id,kind,title,canSplit,canTransfer,live,repairRetest})=>({id,kind,
      ...((recheck||clientScope||repairRetest&&(distinct||extended))&&{titleHash:titleDigest(title)}),
      ...(distinct&&{normalizedTitleHash:checkTitle(title)}),
      ...(repairRetest&&{repairRetest}),...(canSplit&&{canSplit}),
      ...(canTransfer&&{canTransfer}),...(live&&{live})}))};
}

// 原版复验只记本轮已实跑并通过的结果。其他步骤的未决项另行保留，不得混入本轮结案依据。
function failedRecheck(text){
  // 允许测试框架原样输出的零失败计数，不把正常结果误拦成失败。
  const body=String(text).replace(/\b(?:0[ \t]+fail(?:ed|ures?)?|fail(?:ed|ures?)?[ \t]*[=:]?[ \t]*0)\b/giu,'');
  return /未(?:能)?(?:通过|执行|复测|复验|实测|验证|运行|实现|完成)|(?:测试|自测|编译|构建|断言|复验|复测|用例|检查)(?:仍|尚)?(?:失败|报错|不通过)|尚未开发|代码缺失|\b(?:FAIL(?:ED|URES?)?|NOT (?:RUN|TESTED))\b/iu.test(body);
}
const titleDigest=s=>createHash('sha256').update(s).digest('hex');
function checkTitle(title){
  return createHash('sha256').update(title.normalize('NFC').replace(/\s+/gu,'')).digest('hex');
}

// 只拦截明确要求外部实测的新交接。核对隔离样例、说明设备限制，以及旧轮次的待验项保持原规则。
function externalCheck(row){
  const clauses=(row.title+'。'+row.suggestion).split(/[。；！]/u);
  return clauses.some(s=>!/无需|不需要|不涉及|不使用|不连接|不接入|不访问|模拟|合成|替身|离线|重放|仅核对文档/u.test(s)&&
    /(?:真机|实机|实盘|签名机|真实(?:设备|账户|账号|机型|管理台|数据源)|常用\s*iPhone).{0,24}(?:对照|联调|实测|验证|收取|实收|送达|补录|登录|回查)|(?:必须|须|需要|请)(?:用|在|接入|使用|连接)(?:已授权的?)?(?:真机|实机|实盘|签名机|真实(?:设备|账户|账号|数据源))/iu.test(s));
}

// 与服务的 DevelopmentQuality.retestObservation 和 DevelopmentPairedChecks.defect 对齐。
// 只在判定时区分报告名和观察，首件正文、原始证据和所有文件摘要仍须逐一核验。
function retestIssue(evidence,files){
  const defect=/(?:测试|自测|编译|构建|断言|联调|用例|验收|实测|检查|验证|回归|实现)(?:仍|尚)?(?:失败|未通过|报错|不通过)|未实现|尚未开发|代码缺失|缺陷|待修复|需要修复|待决定|请决定/u;
  const exception=/异常未修|无法通过|仍失败|断言错误|不符合预期|仍有问题|实际不符|未修复|本步必须|不可延期|不能延期|必须先/u;
  const failed=text=>defect.test(text)||exception.test(text);
  const reports=new Map();
  // 分片回执只携带清单前四项，预检时还不知道是否会分片。
  for(const [index,file] of (Array.isArray(files)?files:[]).entries()){
    const name=file?.name;
    if(typeof name!=='string'||typeof file.sha256!=='string'||!/^[a-f0-9]{64}$/u.test(file.sha256))continue;
    const base=name.slice(name.lastIndexOf('/')+1);
    if(!/^.+\.(md|txt|json)$/u.test(base))continue;
    for(const title of [base,base.slice(0,base.lastIndexOf('.'))]){
      if(!reports.has(title))reports.set(title,index);
    }
  }
  let invalidTitle=false,unlisted=false;
  const observation=evidence.replace(/《([^《》]+)》/gu,(match,title)=>{
    if(!reports.has(title))return match;
    if(reports.get(title)>=4)unlisted=true;
    if(failed(title.replaceAll('缺陷','')))invalidTitle=true;
    return '';
  }).trim();
  if(unlisted)return '请将书名号引用的复测报告放到清单前 4 项，确保分片后仍能核对文件名';
  if(invalidTitle||failed(observation))return '复测依据仍有失败、缺陷或待处理表述，未解决请保留 OPEN 并填 blocked。'+
    '引用报告请用《完整文件名》，可省略扩展名，文件须在本轮清单前 4 项且摘要正确';
  if(observation.length<8)return '复测依据须在报告名之外写明本轮输入和实际观察，至少 8 字，原文保存到首份文本';
}

// 沙箱预检和最终交付共用相同校验。实测结果只在最终交付时从 Worker 进程读取。
export function qualityIssue(manifest,rules,reference){
  if(!rules)return;
  const {quality:q,outcome}=manifest;
  if(!Object.hasOwn(manifest,'outcome'))return '交接问题时必须填写本轮 outcome';
  if(explicitBlock(manifest)&&!Object.hasOwn(manifest,'quality'))return;
  const fields=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).every(k=>keys.includes(k));
  const extra=rules.due.filter(d=>d.repairRetest).length;
  if(rules.extendedRetest&&q?.repairStep!==undefined)
    return '本轮三项复测不能再次退回开发，请移除 repairStep，未通过的按原编号和原标题报 OPEN、blocked';
  const additional=q?.repairStep!==undefined&&q?.items?.[0]?.id===undefined;
  const capacity=8+(rules.extendedRetest?2:extra)+(additional&&!rules.newDefectOnly?1:0);
  if(capacity>10||!fields(q,['version','items','repairStep'])||q.version!==1||!Array.isArray(q.items)||q.items.length>capacity)
    return '请在清单顶层填 quality，version 为 1，items 最多 '+Math.min(capacity,10)+' 项，无问题填空数组';
  if(Object.hasOwn(q,'repairStep')){
    const defect=q.items[0];
    if(rules.newDefectOnly&&(q.items.length!==1||typeof defect?.title!=='string'||Object.hasOwn(defect,'id')||
        rules.due.some(d=>d.normalizedTitleHash===checkTitle(defect.title))))
      return '仅可退回一个全新独立缺陷，不填 id。旧问题仍未通过请沿用原编号报 OPEN、blocked，不填 repairStep';
    if(outcome!=='blocked'||!rules.repairTargets?.includes(q.repairStep)||defect?.status!=='OPEN'||
        defect.kind!=='general'||rules.due.some(d=>d.id===defect.id&&d.live)||
        typeof defect.suggestion!=='string'||defect.suggestion.trim().length<8||
        typeof defect.evidence!=='string'||defect.evidence.trim().length<8)
      return '仅限已复现且责任明确的第一项普通缺陷，按本轮 repairTargets 指定 repairStep，并提供复现依据和修正建议';
  }
  const pending=new Map(rules.due.map(d=>[d.id,d.kind]));
  const remaining=new Map(rules.targets.map(t=>[t.step,t.remaining]));
  const added=new Set();
  for(const [n,row] of q.items.entries()){
    const label='quality 第 '+(n+1)+' 项';
    if(!fields(row,['id','title','kind','status','step','evidence','suggestion','sample','verification'])||
        !['browser','java','general'].includes(row.kind)||!['RESOLVED','DEFERRED','OPEN','DECISION','DESIGNED','IMPLEMENTED'].includes(row.status))
      return label+'字段、类型或状态无效，不能指定执行器、收件人或权限';
    const valid=(v,max)=>typeof v==='string'&&v.trim()&&v.length<=max&&!/[\u0000-\u001f\u007f]/.test(v);
    const resolved=row.status==='RESOLVED';
    if(!valid(row.title,100)||!valid(row.evidence,160)||(!resolved||Object.hasOwn(row,'suggestion'))&&!valid(row.suggestion,120))
      return label+'请用单行填写标题、复验依据或缺口、下一步建议，分别最多 100、160、120 字，已解决可省略建议';
    const designed=row.status==='DESIGNED';
    const implemented=row.status==='IMPLEMENTED';
    const assigned=rules.due.find(d=>d.id===row.id);
    if((rules.newDefectOnly||rules.extendedRetest)&&assigned?.repairRetest&&assigned.titleHash!==titleDigest(row.title))
      return label+'请沿用原复测编号及原标题，不得调换或修改原问题';
    const closing=resolved&&!!assigned?.live;
    if(designed&&(!rules.design||row.kind!=='general'||assigned&&!assigned.canSplit))
      return label+'只有允许分开验证的技术设计问题才可用 DESIGNED';
    if(implemented&&(!rules.development||row.kind!=='general'||assigned&&!assigned.canTransfer||outcome!=='completed'))
      return label+'只有可转交的常规开发联调项能用 IMPLEMENTED，本步实现与实测必须先通过';
    if(resolved&&assigned?.canTransfer)return label+'外部实测尚未交接，请完成本步实现后用 IMPLEMENTED 交给测试';
    if((designed||implemented)!==Object.hasOwn(row,'sample')||(designed||implemented)&&
        (!valid(row.sample,160)||row.sample.trim().length<8||row.sample.trim()===row.evidence.trim()))
      return label+'请用独立 sample 写明演算或本地测试输入与结果，8 至 160 字';
    if(implemented){
      let body;
      try{body=JSON.parse(manifest.evidence);}catch{/* 下方统一提示 */}
      if(body?.implementation!=='implemented'||typeof body.detail!=='string'||!body.detail.includes(row.sample.trim())||
          !manifest.files?.some(f=>f?.name?.startsWith('code/')&&implementationFile(f.name)&&
            row.evidence.includes(f.name.split('/').at(-1))))
        return label+'请在 evidence 指明本轮清单中实际修改的实现文件名，sample 摘录开发 detail 的本地复测结果';
      if(/(?:测试|自测|编译|构建|断言|联调|用例|验收|实测|检查)(?:仍|尚)?(?:失败|未通过|报错|不通过)|未实现|尚未开发|代码缺失/u
          .test(row.sample+' '+row.evidence))return label+'不能把实现缺口或失败测试转给后续联调';
    }
    if(closing!==Object.hasOwn(row,'verification')||closing&&row.verification!=='INTEGRATION')
      return label+'真实核验必须有本轮联调依据并声明 verification=INTEGRATION，模拟结果不能结案';
    if(closing&&/仅(?:做|用|有|通过)?(?:模拟|离线|替身|本地)|未(?:能|做|经|进行|完成)?(?:真机|实测|验证|联调|实盘|接入|授权)|待(?:实测|联调|验证)|(?:真机|实际|实盘|联调|真实环境)(?:仍|尚)?(?:未|待)|模拟器|模拟数据|桩服务|未执行/u.test(row.evidence))
      return label+'缺少真实观察，请保留到期项并报告受阻';
    if(resolved&&assigned?.repairRetest){
      const issue=retestIssue(row.evidence,manifest.files);
      if(issue)return label+issue;
    }
    if((designed||implemented||closing)&&row.evidence.trim().length<8)return label+'请补充可追溯的设计依据或联调实际结果';
    const text=JSON.stringify(row);
    if(sensitive.test(text)||/ghp_\w{20}|github[_]pat_\w{20}/i.test(text))
      return label+'请去除凭据和私有路径';
    if(Object.hasOwn(row,'id')){
      if(pending.get(row.id)!==row.kind)return label+'请逐条沿用 due 的 id 和 kind，不能重复或自编编号';
      if(row.status==='DEFERRED')return label+'本轮到期问题不能再次延期';
      pending.delete(row.id);
    }else{
      const key=JSON.stringify([row.step,row.title.trim()]);
      if(added.has(key))return label+'同一步骤的相同新问题请合并';
      added.add(key);
    }
    if(row.status==='DEFERRED'||designed||implemented){
      if(!assigned&&row.kind==='general'&&(rules.design||rules.development)){
        if(rules.reserved?.includes(checkTitle(row.title)))
          return label+'已有同名真实联调。已覆盖的不重复交接，独立需求写清不同验证目标。既有验收仍须实测';
        if(row.status==='DEFERRED'&&externalCheck(row))
          return label+'外部实测不能作为普通延期。核实已有排期，否则按阶段提供本地验证依据，选 integration 测试步骤；条件不足如实受阻';
      }
      if((designed||implemented)&&!rules.targets.some(t=>t.step===row.step&&t.integration))
        return label+'真实联调只可交给标注 integration 的测试步骤';
      if(!rules.targets.some(t=>t.step===row.step&&(row.kind==='general'||t.kind===row.kind)))
        return label+'请选 targets 中能验证该类型的后续步骤，step 使用原始整数下标';
      if(!remaining.get(row.step))return label+'超出该步骤可接收的问题数，请合并同类项并保留全部复验要求';
      remaining.set(row.step,remaining.get(row.step)-1);
    }else{
      if(Object.hasOwn(row,'step'))return label+'只有延期才填 step';
      if(rules.kind&&row.kind!=='general'&&row.kind!==rules.kind)return label+'实测类型与当前步骤不匹配';
    }
    if(row.status==='DECISION'&&outcome!=='needs_input')return label+'本人决定须填 needs_input';
    if(row.status==='OPEN'&&outcome!=='blocked')return label+'尚未解决须填 blocked';
    if(outcome==='blocked'&&row.status!=='OPEN'||outcome==='needs_input'&&row.status!=='DECISION')
      return label+'受阻只列 OPEN，等待本人决定只列 DECISION，均不可结案或延期';
  }
  if(outcome==='completed'&&pending.size)return '请逐项答复本轮 due，不能漏报或重复延期';
  if(pending.size+q.items.length>capacity)return '本轮已有和新增问题合计最多 '+capacity+' 条，请合并同类项';
  if(q.items.length||rules.due.length){
    let body;
    try{body=JSON.parse(manifest.evidence);}catch{/* 普通核验依据可以是文本 */}
    if(body?.implementation==='rechecked'){
      if(!rules.frontendRecheck||outcome!=='completed'||q.items.length!==rules.due.length||
          q.items.some(row=>!row.id||row.status!=='RESOLVED'||row.evidence.trim().length<8||
            rules.due.find(d=>d.id===row.id&&d.kind===row.kind)?.titleHash!==titleDigest(row.title))||
          new Set(q.items.map(row=>checkTitle(row.evidence))).size!==q.items.length)
        return '原版复验只按本轮编号、原标题逐一填写 RESOLVED，分别写明操作与结果，每项至少8字';
      if(failedRecheck(body.detail)||q.items.some(row=>failedRecheck(row.evidence)))
        return '本轮仍有失败或未验项目，请修复复测或如实报告受阻';
    }
    if(body?.implementation==='notApplicable'){
      if(!rules.clientScope)return '有待办或交接问题时不能声明本岗位不涉及';
      const row=q.items[0];
      if(outcome!=='completed'||q.items.length!==1||row.id!==rules.due[0].id||row.status!=='RESOLVED'||
          row.kind!=='general'||titleDigest(row.title)!==rules.due[0].titleHash||row.evidence.trim().length<8||
          typeof body.detail!=='string'||!body.detail.includes(row.id)||!body.detail.includes(row.evidence))
        return '客户端范围复核须按唯一原编号和标题填写 RESOLVED，在 detail 中写入原编号和实际核验依据原文（至少 8 字）';
    }
  }
  const note=JSON.stringify({evidence:reference||manifest.evidence,quality:q});
  if(tooLarge(note))return '核验依据和问题记录过长，请压缩文字，保留交接和文件索引空间';
}

// 对照本轮首份已验摘要的文本。模型声明本身不能替代有据可查的实测记录。
export function phaseFileIssue(manifest,rules,name,content){
  if(!rules||!manifest.quality)return;
  if(manifest.outcome==='completed'&&rules.clientScope){
    let body;
    try{body=JSON.parse(manifest.evidence);}catch{return '请用 JSON 记录本轮客户端范围核验依据';}
    const row=manifest.quality.items?.[0];
    if(body?.implementation==='notApplicable'&&(!row||!content?.includes(row.id)||!content.includes(row.evidence)||
        content.includes('\0')||content.includes('\ufffd')))
      return '客户端范围复核须将原编号和本轮 evidence 原文写入首份附件';
  }
  if(manifest.outcome==='completed'&&rules.frontendRecheck){
    let body;
    try{body=JSON.parse(manifest.evidence);}catch{/* 开发证据由 implementationIssue 报错 */}
    if(body?.implementation==='rechecked'){
      if(!content?.includes(body.detail)||content.includes('\0')||content.includes('\ufffd')||
          manifest.quality.items.some(item=>!content.includes(item.evidence)))
        return '原版复验须把 detail 和每项 evidence 原文写入本轮 txt 文件';
      if(failedRecheck(content))return '原版复验报告仍有未通过或未执行项，请复测或如实报告受阻';
    }
  }
  if(manifest.outcome==='completed'&&rules.localKeys){
    if(!name?.endsWith('.txt')||content!==manifest.evidence)
      return '关联自测请将首份 txt 与 evidence 完全对齐，包括末尾换行';
    const lines=content.split(/\r?\n/u);
    for(const key of rules.localKeys){
      const records=lines.map(line=>/^本地自测「([^」]+)」(.+)$/u.exec(line))
        .filter(hit=>hit&&titleDigest(hit[1])===key);
      if(records.length!==1||records[0][0].length>160||records[0][2].trim().length<8)
        return '逐项写一行 本地自测「原标题」实跑方法和具体结果，整行不超160字。外部验收仍须独立执行';
    }
  }
  for(const item of manifest.quality.items){
    const designed=item.status==='DESIGNED';
    const closing=item.status==='RESOLVED'&&rules.due.some(d=>d.id===item.id&&d.live);
    const pair=closing&&rules.pairKeys?.find(([id])=>id===item.id);
    if(pair){
      const parts=item.evidence.split('；实测「');
      const parse=(s,key)=>{
        const match=/^([^」]+)」([^｜]+)｜([^｜]+)$/u.exec(s);
        return match&&titleDigest(match[1])===key&&match[2].trim().length>=2&&match[3].trim().length>=8?
          match[3].trim():null;
      };
      const one=parts[0].startsWith('实测「')&&parse(parts[0].slice(3),pair[1]);
      const two=parts.length===2&&parse(parts[1],pair[2]);
      if(!one||!two||one===two)
        return '请用 实测「主项标题」环境｜实测观察；实测「关联标题」环境｜实测观察 分别记录。缺少真实依据请如实报告受阻';
    }
    const returning=manifest.quality.repairStep!==undefined&&item===manifest.quality.items[0];
    const retest=item.status==='RESOLVED'&&rules.due.some(d=>d.id===item.id&&d.repairRetest);
    if(!designed&&!closing&&!returning&&!retest)continue;
    if(!/\.(md|txt|json)$/u.test(name||'')||!content?.includes(item.evidence)||designed&&!content.includes(item.sample))
      return '请将核验依据 evidence 和设计演算 sample（如有）原文保存在首份 md、txt 或 json 交付文件中';
  }
}

// 只认当前派单指定的核对点。历史材料里的同名字段不能切换本步的交付要求。
export function checkpointKind(input){
  const kind=input.checkpoint;
  if(kind===undefined)return;
  const {key,stepType,type}=input.config||{};
  if(kind==='ARCHITECTURE'&&key===55||kind==='DELIVERY'&&[12,14].includes(key)&&(stepType||type)==='rd.verify')
    return kind;
  throw Error('架构与交付核对须对应本轮技术评审或测试步骤');
}

// 沙箱和归档使用相同的清单与首件原文。声明可供判断，不替代质量记录、实测器或本人确认。
export function checkpointIssue(kind,manifest,quality,name,content){
  if(!kind)return;
  const completed=manifest.outcome==='completed';
  if(!completed&&!explicitBlock(manifest))return '请在核对清单填写本轮 outcome';
  let body;
  try{body=JSON.parse(manifest.evidence);}catch{/* 未完成时可以只交回受阻说明。 */}
  const architecture=kind==='ARCHITECTURE';
  const blockers=body?.gate?.blockers;
  if(architecture&&completed&&(!Array.isArray(blockers)||blockers.some(v=>missingSummary(v))))
    return '技术评审请填写 gate.blockers 数组，无问题填 []';
  if(!Object.hasOwn(body??{},'checkpoint')){
    if(!completed||architecture&&blockers.length)return;
    return '请在 evidence 的 JSON 字符串中补齐本轮 checkpoint';
  }
  const item=body.checkpoint;
  const fields=architecture?['recommendation','repositories','environment','delivery']:['entry','verified','remaining'];
  if(item?.kind!==kind||Object.keys(item).length!==fields.length+2)
    return 'checkpoint 只能包含本轮规定的字段及对应 kind';
  for(const field of fields){
    const value=item[field],min=field==='verified'?8:4;
    if(typeof value!=='string'||value!==value.trim()||value.length<min||value.length>120||
        /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value))
      return 'checkpoint.'+field+' 请填写 '+min+' 至 120 字单行文本，去掉首尾空白';
  }
  if(sensitiveField(item))return unsafeReceipt('checkpoint');
  if(architecture){
    if(!['KEEP','DECIDE'].includes(item.decision))return '架构 decision 只能填 KEEP 或 DECIDE';
    if(item.decision==='DECIDE'&&missingSummary(body.gate?.question))
      return '有待决定的资源或关键取舍，请在 gate.question 一次列清并给出建议';
    return;
  }
  const state=item.readiness;
  if(!['VERIFIED','MANUAL','BLOCKED'].includes(state)||completed!==(state==='VERIFIED'))
    return '只有 VERIFIED 能填 completed，缺少实现填 BLOCKED 并报告受阻';
  if(state==='BLOCKED')return;
  if(fields.some(k=>/未实现|未开放|无法登录|尚未接通|仅限调试|入口不可用|核心功能缺失/u.test(item[k])))
    return '当前入口或核心功能仍不可用，请填 BLOCKED 并按缺陷处理';
  if(state==='MANUAL'){
    // 只有到期的实测可以交还本人，不能夹带新缺陷或丢掉原编号。最终移交仍由服务端逐仓核对。
    const q=manifest.quality,due=quality?.due;
    if(manifest.outcome!=='blocked'||q?.repairStep!==undefined||!Array.isArray(q?.items)||
        !due?.some(d=>d.live)||q.items.length!==due.length||due.some(d=>d.repairRetest||
          !q.items.some(row=>row?.id===d.id&&row.kind==='general'&&row.status==='OPEN')))
      return 'MANUAL 仅限等待真实验证，须填 blocked，逐项保留原实测编号为 OPEN，缺陷应退回修复';
  }else if(/仅(?:做|有|用|通过)?(?:模拟|离线|编译|静态)|未实测|未验证|mock only|not tested/iu.test(item.verified)){
    return '模拟或未验证的结果不能作为 VERIFIED 的实测依据';
  }
  if(!/\.(?:md|txt|json)$/u.test(name||'')||!content?.includes(item.verified))
    return '请在首份 md、txt 或 json 中逐字保留 checkpoint.verified 的实测依据';
}

// 只有普通核验可以复用附件。关联自测要逐字核对原文，评审、开发或审批绝不能用引用代替。
export function verifyText(input){
  const type=input.config?.stepType||input.config?.type;
  return !input.checkpoint&&type==='rd.verify'&&[10,11,12,14,22,23].includes(input.config.key)&&
    input.githubDelivery===true&&!!input.handoff&&input.quality?.kind==='general'&&
    !input.quality.pairedChecks&&!input.quality.due?.some(d=>d.pairedCheck)&&
    !input.review&&!input.codeReview&&!input.codeDelivery&&!input.documentationDelivery&&!input.repair&&
    !input.rerunOf&&input.returnToReview==null&&!input.authorization&&!input.authorizedAction&&!input.deliveryOnly;
}

// 预检先核对清单摘要，最终交付再对照真实字节和已校验的分片。只引用完全相同的普通文本。
export function textReference(enabled,evidence,file){
  if(!enabled||!file||!(/^[^/]+\.(txt|md)$/u.test(file.name))||typeof evidence!=='string'||
      sensitive.test(evidence)||/^[\[{]/u.test(evidence.trimStart())||
      createHash('sha256').update(evidence).digest('hex')!==file.sha256)return;
  try{JSON.parse(evidence);return;}catch{/* 仅普通文本 */}
  return '完整核验依据见本轮原件 '+file.name+'，SHA-256 '+file.sha256;
}

export const tooLarge=output=>output.length>7000||Buffer.byteLength(output)>15000;

// 先检查原始字段，再检查最终序列化内容。仅输出固定字段名或清单序号，绝不拼接命中内容。
const unsafeReceipt=field=>field+'含疑似凭据或私有路径。请移除敏感内容，用“认证请求头”等通用名称说明操作和实际结果，路径用项目相对路径。';

function sensitiveField(value){
  const pending=[value];
  while(pending.length){
    const item=pending.pop();
    if(typeof item==='string'&&sensitive.test(item))return true;
    if(item&&typeof item==='object'){
      for(const [key,child] of Object.entries(item)){
        if(sensitive.test(key))return true;
        pending.push(child);
      }
    }
  }
  return false;
}

// 文件正文仍走 fileIssue，避免把可安全分片的源码判空表达式当成回执内容。
export function receiptSafetyIssue(manifest){
  const fields=[];
  for(const field of ['summary','evidence','quality','resolution']){
    if(sensitiveField(manifest?.[field]))fields.push(field);
  }
  if(sensitiveField(manifest?.handoff?.resolution))fields.push('handoff.resolution');
  if(Array.isArray(manifest?.files)){
    const index=manifest.files.findIndex(file=>sensitiveField(file?.name));
    if(index>=0)fields.push('files 清单第 '+(index+1)+' 项文件名');
  }
  if(fields.length)return unsafeReceipt(fields.join('、'));
}

export function receiptIssue(output){
  let packet;
  try{packet=JSON.parse(output);}catch{/* 非结构化内容仍按完整回执检查 */}
  const issue=receiptSafetyIssue(packet);
  if(issue)return issue;
  if(sensitive.test(output))return unsafeReceipt('交付回执');
  if(tooLarge(output))return '交付回执过长，请缩短摘要或拆分任务';
}

function checkLocal({result,repos,captures,handoff,event,task,inputs,review,codeDelivery,documentation,correction,codeReview,kickoff,canBlock,choices,quality,prototype,inquiry,verify,checkpoint}){

  const cwd=realpathSync(process.cwd());
  function read(name,max){
    const path=join(cwd,name);
    const stat=lstatSync(path);
    if(!stat.isFile()||stat.nlink!==1||stat.size>max||realpathSync(path)!==path)throw Error();
    return readFileSync(path);
  }
  let manifest;
  try{
    manifest=JSON.parse(read(result,65536));
    if(manifest?.event!==event||manifest?.task!==task)throw Error();
    const unsafe=receiptSafetyIssue(manifest);
    if(unsafe)return [unsafe];
    if(typeof manifest.evidence!=='string'||manifest.evidence.trim().length<8)throw Error();
  }catch{return ['请核对结果 JSON、任务、事件、证据及 64 KiB 限制'];}
  const issues=manifestIssues(manifest.files,result,repos,handoff,documentation,captures);
  const reference=textReference(verify,manifest.evidence,manifest.files?.[0]);
  const qualityError=qualityIssue(manifest,quality,reference);
  if(qualityError)issues.push(qualityError);
  const blocked=canBlock&&explicitBlock(manifest);
  if(inquiry){
    const issue=inquiryIssue(manifest,inquiry);
    if(issue)issues.push(issue);
  }
  if(prototype&&!blocked&&!issues.length&&!manifest.files.some(f=>f.name.endsWith('.html')))issues.push(htmlRequired);
  if(!blocked&&!issues.length&&codeDelivery){
    const issue=implementationIssue(manifest,repos,correction,documentation,quality?.frontendRecheck);
    if(issue)issues.push(issue);
  }
  if(!blocked&&codeReview){
    let gate;
    try{gate=JSON.parse(manifest.evidence)?.gate}catch{/* 提示补齐结构化结论 */}
    if(!Array.isArray(gate?.blockers)||!Array.isArray(gate.ownerKeys)||
       gate.ownerKeys.length!==gate.blockers.length||gate.ownerKeys.some(k=>![8,9,13,24].includes(k)))
      issues.push('代码审查的 gate.ownerKeys 须与 blockers 逐条对应，无问题填两个空数组');
  }
  try{
    const outcome=deliveryOutcome(manifest);
    const issue=kickoff&&kickoffIssue(manifest,outcome,choices);
    if(issue)issues.push(issue);
  }catch(error){issues.push(error.message);}
  if(inputs){
    const notes=manifest.handoff;
    if(!Array.isArray(notes)||notes.length!==inputs.length||inputs.some((id,i)=>
      notes[i]?.event!==id||typeof notes[i].note!=='string'||notes[i].note.trim().length<8||
      notes[i].note.length>500)||new Set(notes.map(n=>n.note.trim())).size!==notes.length)
      issues.push('按交接索引逐项填写 handoff，保留事件顺序并分别说明依据');
  }
  if(review&&blocked&&missingSummary(manifest.summary))issues.push('请在 summary 中说明无法继续的原因');
  if(review&&!blocked){
    const issue=resolutionIssue(manifest,review.count);
    if(issue)issues.push(issue);
    else{
      const body=JSON.parse(manifest.evidence);
      if(typeof body.detail!=='string'||!body.detail.trim()||body.answers.some((a,i)=>a?.id!==i+1||
         !['已答复','已修改','待落实','未采纳'].includes(a.status)||typeof a.reply!=='string'||!a.reply.trim()||a.reply.length>600))
        issues.push('请填写 detail 并按顺序逐项答复，核对编号、状态和答复内容');
      const gate=body.gate;
      if(review.verify&&(!Array.isArray(gate?.blockers)||typeof gate.question!=='string'||
         (!gate.blockers.length&&!gate.question.trim()&&['source','scope','exceptions','acceptance'].some(k=>
             typeof gate[k]!=='string'||!gate[k].trim()))))
        issues.push('复审核对 gate 的问题、阻塞项，若均为空则须说明来源、范围、例外和验收依据');
    }
  }
  if(issues.length)return issues;
  if(quality||checkpoint){
    // 预留最终生成的交接、版本和分片索引。附加文件仍独立验签，不计入正文预算。
    const files=manifest.files.slice(0,4).map(({name,sha256})=>({name,sha256}));
    const preview={files,summary:manifest.summary,quality:manifest.quality,resolution:manifest.resolution,
      evidence:reference||manifest.evidence};
    const reserve=1150+repos.length*90;
    if(tooLarge(JSON.stringify(preview)+' '.repeat(reserve)))
      issues.push('回执过长。保留全部问题编号、实测结论和必要结构，长日志另存附件，精简摘要与重复说明。'+
        (verify?'普通文本可将 evidence 与首份根目录 txt 完全对齐，包括末尾换行。':''));
  }
  const general=quality&&manifest.quality?.items.some(row=>row.kind==='general'&&row.status==='RESOLVED');
  let bytes=0,hasEvidence=false,hasBody=false;
  for(const [index,entry] of manifest.files.entries()){
    try{
      const body=read(entry.name,12*1024*1024-bytes);
      const unsafe=fileIssue(entry.name,body.toString('utf8'),index,repos);
      if(unsafe)issues.push(unsafe);
      if(documentation&&index<4&&repos.some(r=>r.kind==='docs'&&entry.name.startsWith(r.prefix+'/')&&
         documentationFile(entry.name.slice(r.prefix.length+1)))&&documentationText(body.toString()))hasBody=true;
      if(general&&!hasEvidence)hasEvidence=!!body.toString().trim();
      if(!index){
        const content=body.toString();
        const phaseIssue=phaseFileIssue(manifest,quality,entry.name,content)||
          checkpointIssue(checkpoint,manifest,quality,entry.name,content);
        if(phaseIssue)issues.push(phaseIssue);
      }
      const issue=choices&&alignmentFileIssue(body);
      if(issue)issues.push(issue);
      bytes+=body.length;
      if(createHash('sha256').update(body).digest('hex')!==entry.sha256)issues.push('清单第 '+(index+1)+' 项摘要不符');
    }catch{issues.push('清单第 '+(index+1)+' 项不可读或超过 12 MiB 总量限制');}
  }
  if(!issues.length){
    try{checkSets(repos,manifest.files,process.cwd());}
    catch{issues.push('入口、资源或构建基线不一致，请逐件核对摘要并重建');}
  }
  if(general&&!hasEvidence)issues.push('解决问题须提供本轮可核对的非空成果');
  if(documentation&&!blocked&&!hasBody)issues.push('请在清单前 4 项提供至少 16 字的 Markdown 正文，标题、链接和占位符不能代替正文');
  return issues;
}

export function installPreflight({cwd,name,event,task,repos=[],input,readSet}){
  const options={result:name,event,task,handoff:!!input.handoff,kickoff:input.kickoff===true,canBlock:canReportBlock(input),
    repos:repos.map(({kind,prefix,prototypeSet})=>({kind,prefix,prototypeSet}))};
  options.prototype=prototypeRequired(input);
  options.captures=captureStep(input);
  if(input.review?.userInquiry===true)options.inquiry=input.review.items.length;
  options.codeDelivery=input.codeDelivery===1;
  options.documentation=input.documentationDelivery===1;
  options.correction=Number.isInteger(input.returnToReview);
  options.codeReview=input.codeReview===1;
  options.choices=restartChoices(input);
  options.quality=qualityRules(input);
  options.checkpoint=checkpointKind(input);
  options.verify=verifyText(input);
  if(readSet)options.inputs=readSet.index.map(row=>row.event);
  if(input.handoff&&((input.config?.key===51&&input.review?.mode==='revise')||
    (input.config?.key===50&&input.review?.mode==='verify'))){
    options.review={count:input.review.items.length,verify:input.review.mode==='verify'};
  }
  const script=readFileSync(new URL('./development-preflight.mjs',import.meta.url),'utf8')+
    '\nconst errors=checkLocal('+JSON.stringify(options)+');\n'+
    "if(errors.length){console.error(errors.join('\\n'));process.exitCode=1;}else console.log('清单预检通过，待 Worker 独立核验');\n";
  writeFileSync(join(cwd,'.steer-check.mjs'),script,{mode:0o400,flag:'wx'});
  const check='结果 JSON 写好后在本轮工作区运行 node .steer-check.mjs。按提示在本轮修正文件格式、引用及摘要，再次预检。不得修改或交付预检工具，不得改名伪装不支持的文件。回执和最终首行只描述实际操作与结果，不粘贴认证头、凭据示例或本机绝对路径。';
  if(options.inquiry)return check+'预检无法完成时说明缺口。';
  if(options.verify)return check+'核验正文保存在首份根目录 txt，evidence 可与它完全同文，包含末尾换行。回执太长时由节点自动引用完整原件。预检无法完成时说明缺口。';
  return check+'差异和校验表等纯文本请用 .txt，保留原件。resolution.open 只列本轮诉求中的缺口，任何未解决项须对应待落实答复。历史状态和范围外的限制应完整保留在正文及依据。预检无法完成时说明缺口。';
}

// 仅从干净检出读取声明。绝不执行仓库构建程序，按原入口的字节顺序核对内嵌资源。
const digest=value=>createHash('sha256').update(value).digest('hex');
// 只解析语法树，不导入或执行项目脚本。输出变量必须只有一次直接绑定。
const inspectBuild=String.raw`
import ast, json, sys
tree = ast.parse(sys.stdin.buffer.read().decode('utf8'))
nodes = list(ast.walk(tree))
def calls(method):
    return [n for n in nodes if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)
            and n.func.attr == method]
def literal(node):
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else ''
def path(node):
    if (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == 'Path'
            and len(node.args) == 1 and not node.keywords):
        return literal(node.args[0])
    return ''
# 仅允许能证明接收者为文本的替换。收集全部绑定，遇到不明来源或循环依赖就停止。
def text_replacements():
    assigned = {}
    stores = set()
    excluded = set()
    for n in nodes:
        if isinstance(n, (ast.Assign, ast.AnnAssign)):
            targets = n.targets if isinstance(n, ast.Assign) else [n.target]
            for target in targets:
                if isinstance(target, ast.Name):
                    assigned.setdefault(target.id, []).append(n.value)
                    stores.add(target)
        if isinstance(n, ast.arg):
            excluded.add(n.arg)
        if isinstance(n, ast.FunctionDef):
            excluded.add(n.name)
    excluded.update(n.id for n in nodes if isinstance(n, ast.Name)
                    and isinstance(n.ctx, ast.Store) and n not in stores)
    def text(expr, known):
        if isinstance(expr, ast.Constant):
            return isinstance(expr.value, str)
        if isinstance(expr, ast.Name):
            return expr.id in known
        if isinstance(expr, ast.BinOp) and isinstance(expr.op, ast.Add):
            return text(expr.left, known) and text(expr.right, known)
        if isinstance(expr, ast.Subscript) and isinstance(expr.slice, ast.Slice):
            return text(expr.value, known)
        if isinstance(expr, ast.Call) and isinstance(expr.func, ast.Attribute):
            if expr.func.attr == 'read_text':
                return True
            if expr.func.attr in ('replace', 'strip', 'join'):
                return text(expr.func.value, known)
        return False
    known = set()
    for _ in range(len(assigned)):
        before = len(known)
        for name, values in assigned.items():
            if name not in excluded and text(values[0], known) and all(
                    text(v, known | {name}) for v in values[1:]):
                known.add(name)
        if len(known) == before:
            break
    return all(text(c.func.value, known) and len(c.args) in (2, 3) and not c.keywords
               for c in calls('replace'))

# 只接受静态路径和文本拼装。限制整个脚本的调用来源，避免经别名或辅助函数改写模块字典。
def static_build(origin):
    helpers = {n.name for n in tree.body if isinstance(n, ast.FunctionDef)}
    direct = {'Path', 'len', 'ValueError', 'str', 'print'} | helpers
    protected = direct | {'__file__', 'os'}
    statements = (ast.Import, ast.ImportFrom, ast.Assign, ast.AnnAssign, ast.Expr, ast.If, ast.For,
                  ast.Assert, ast.Raise, ast.Global, ast.FunctionDef, ast.Return, ast.Pass)
    methods = {'read_text', 'write_text', 'replace', 'count', 'index', 'startswith', 'endswith',
               'strip', 'join', 'split', 'resolve', 'parent'}
    directory = ast.parse('os.chdir(Path(__file__).resolve().parent)').body[0].value
    invoked = {n.func for n in nodes if isinstance(n, ast.Call)}
    if not text_replacements():
        return False
    for n in nodes:
        if isinstance(n, ast.Attribute) and n.attr != 'parent' and n not in invoked:
            return False
        if isinstance(n, (ast.NamedExpr, ast.Starred, ast.Lambda, ast.comprehension)):
            return False
        if isinstance(n, ast.FunctionDef) and n.name in ('Path', 'os', '__file__'):
            return False
        if isinstance(n, ast.ImportFrom):
            if n is not origin or len(n.names) != 1:
                return False
        if isinstance(n, ast.Import) and any(a.name != 'os' or a.asname for a in n.names):
            return False
        if isinstance(n, ast.stmt) and not isinstance(n, statements):
            return False
        if isinstance(n, ast.FunctionDef) and (n not in tree.body or n.decorator_list):
            return False
        if isinstance(n, (ast.Attribute, ast.Subscript)) and not isinstance(n.ctx, ast.Load):
            return False
        if isinstance(n, ast.Attribute) and n.attr not in methods:
            if n.attr != 'chdir' or not any(isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call)
                    and stmt.value.func is n and ast.dump(stmt.value) == ast.dump(directory) for stmt in tree.body):
                return False
        if isinstance(n, ast.Call) and not isinstance(n.func, ast.Attribute):
            if not isinstance(n.func, ast.Name) or n.func.id not in direct:
                return False
        # 禁止把可调用对象作为数据传递，再借受信任的名称调用。
        if isinstance(n, ast.Name) and not isinstance(n.ctx, ast.Load) and n.id in protected:
            return False
        if isinstance(n, ast.arg) and n.arg in protected:
            return False
    return True
def path_suffixes():
    # 只保留最长扩展名所需的尾部，避免长拼接产生大量中间文本。结果仅用于发现候选。
    tails = {}
    for n in reversed(nodes):
        if isinstance(n, ast.Constant) and isinstance(n.value, str):
            tails[n] = n.value[-5:].lower()
        elif isinstance(n, ast.BinOp) and isinstance(n.op, ast.Add) and n.right in tails:
            tails[n] = (tails.get(n.left, '') + tails[n.right])[-5:]
    return set(tails.values())

def auxiliary_only():
    # 目录内未识别的调用默认交给上层按项目范围拒绝，不能靠文件名后缀证明无关。
    # 保留纯计算和既有的文本快照同步工具，临时流本身不表示有入口构建。
    pure = {'print', 'len', 'str', 'dict', 'sorted', 'any', 'ValueError', 'SystemExit', 'Path'}
    functions = {n.name for n in tree.body if isinstance(n, ast.FunctionDef)}
    trusted = pure | functions
    for n in nodes:
        if isinstance(n, ast.alias):
            bound = n.asname or n.name.split('.')[0]
            if bound == '*' or (bound in trusted and (bound != 'Path' or n.name != 'Path')):
                return False
        if isinstance(n, ast.ImportFrom) and n.module != 'pathlib' and any(a.name == 'Path' for a in n.names):
            return False
        if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store) and n.id in trusted:
            return False
        if isinstance(n, ast.arg) and n.arg in trusted:
            return False
    # 仅允许直接在 with 绑定的临时流上写入。流外的文件操作不能由流的存在担保。
    streams = set()
    for block in nodes:
        if not isinstance(block, ast.With) or len(block.items) != 1:
            continue
        item = block.items[0]
        factory = item.context_expr
        if not (isinstance(factory, ast.Call) and isinstance(factory.func, ast.Attribute)
                and factory.func.attr == 'NamedTemporaryFile' and isinstance(factory.func.value, ast.Name)
                and factory.func.value.id == 'tempfile' and isinstance(item.optional_vars, ast.Name)):
            continue
        streams.add(factory)
        for stmt in block.body:
            call = stmt.value if isinstance(stmt, ast.Expr) else None
            if (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                    and call.func.attr in ('write', 'close') and isinstance(call.func.value, ast.Name)
                    and call.func.value.id == item.optional_vars.id):
                streams.add(call)
            else:
                return False
    if not text_replacements():
        return False
    for n in nodes:
        if not isinstance(n, ast.Call):
            continue
        if isinstance(n.func, ast.Name) and n.func.id in trusted:
            continue
        if n in streams or (isinstance(n.func, ast.Attribute) and n.func.attr == 'replace'):
            continue
        if isinstance(n.func, ast.Attribute) and n.func.attr in ('read_text', 'resolve', 'exists'):
            continue
        return False
    return True

def inspect():
    # 同时引用页面和资源的脚本可能通过任意函数构建。未知调用不能证明它是静态页。
    paths = path_suffixes()
    page = any(value.endswith(('.html', '.htm')) for value in paths)
    asset = any(value.endswith(('.css', '.js')) for value in paths)
    candidate = page and asset
    # 先判定读写范围，再决定能否用文本构建规则验证。保留绑定到变量的方法引用。
    attrs = [n for n in nodes if isinstance(n, ast.Attribute)]
    inputs = [n for n in attrs if n.attr in ('read_text', 'read_bytes')]
    outputs = [n for n in attrs if n.attr in ('write_text', 'write_bytes')]
    opens = any(isinstance(n, ast.Name) and n.id == 'open' for n in nodes) or any(
        n.attr == 'open' for n in attrs)
    if not candidate and not inputs and not opens and outputs:
        return 'unresolved'
    if not candidate and not outputs and not opens:
        if not auxiliary_only():
            return 'unresolved'
        if not inputs:
            return None
    reads = calls('read_text')
    writes = calls('write_text')
    unsupported = opens or len(inputs) != len(reads) or len(outputs) != len(writes)
    if unsupported or not (page or asset) or (candidate and (not reads or not writes)):
        if not candidate and not outputs and not opens:
            return None
        # 明确使用路径的候选即使缺件也不能回退。其余工具由调用方按冻结目录区分。
        receivers = [n.value for n in inputs + outputs]
        receivers.extend(n.value for n in tree.body if isinstance(n, (ast.Assign, ast.AnnAssign)))
        if any(isinstance(src, ast.Call) and isinstance(src.func, ast.Name)
               and src.func.id == 'Path' for src in receivers):
            return False
        return 'unresolved'
    bindings = [n for n in tree.body if isinstance(n, (ast.Assign, ast.AnnAssign))
                and path(n.value).lower().endswith('.html')]
    if not bindings and not writes:
        return None
    if len(bindings) != 1 or len(writes) != 1:
        return False
    binding = bindings[0]
    targets = binding.targets if isinstance(binding, ast.Assign) else [binding.target]
    if len(targets) != 1 or not isinstance(targets[0], ast.Name):
        return False
    name = targets[0].id
    # 只信任在使用前由模块直接导入的 pathlib.Path，排除别名冲突和重新绑定。
    imports = [(stmt, alias) for stmt in tree.body if isinstance(stmt, ast.ImportFrom)
               and stmt.module == 'pathlib' and not stmt.level for alias in stmt.names
               if alias.name == 'Path' and alias.asname in (None, 'Path')]
    if len(imports) != 1 or name == 'Path':
        return False
    origin, constructor = imports[0]
    directories = calls('chdir')
    if len(directories) > 1 or any(d.lineno >= binding.lineno or
                                   any(d.lineno >= r.lineno for r in reads) for d in directories):
        return False
    if not static_build(origin):
        return False
    if any(isinstance(n, ast.Name) and n.id == 'Path' and
           (not isinstance(n.ctx, ast.Load) or n.lineno <= origin.lineno) for n in nodes):
        return False
    if any(isinstance(n, ast.arg) and n.arg in ('Path', name) for n in nodes):
        return False
    if any(isinstance(n, ast.Name) and n.id == name and n is not targets[0]
           and not isinstance(n.ctx, ast.Load) for n in nodes):
        return False
    # 仅认模块顶层直接写入。函数参数、闭包和类内同名对象不能证明指向该路径。
    if not any(isinstance(stmt, ast.Expr) and stmt.value is writes[0] for stmt in tree.body):
        return False
    for node in nodes:
        if node is constructor:
            continue
        if isinstance(node, ast.alias) and (node.asname or node.name.split('.')[0]) in (name, 'Path', '*'):
            return False
        if getattr(node, 'name', None) in (name, 'Path'):
            return False
        if getattr(node, 'rest', None) in (name, 'Path'):
            return False
    dest = writes[0].func.value
    if not isinstance(dest, ast.Name) or dest.id != name or writes[0].lineno <= binding.lineno:
        return False
    assets = []
    for read in reads:
        src = read.func.value
        if read.args or any(k.arg != 'encoding' or literal(k.value).lower() not in ('utf8','utf-8')
                            for k in read.keywords):
            return False
        if isinstance(src, ast.Name) and src.id == name:
            continue
        assets.append(path(src))
    return [path(binding.value), assets]
print(json.dumps(inspect()))
`;
const buildCache=new Map();
export function prototypeSet(build,read,inScope=true){
  const body=read(build);
  const key=digest(body);
  if(!buildCache.has(key)){
    const parsed=spawnSync('python3',['-I','-S','-B','-c',inspectBuild],{input:body,encoding:'utf8',timeout:10000});
    if(parsed.status!==0)throw Error('无法解析历史入口，请检查 Python 3 和脚本语法 '+build);
    if(buildCache.size>=64)buildCache.clear();
    buildCache.set(key,JSON.parse(parsed.stdout));
  }
  const result=buildCache.get(key);
  if(result===null||(result==='unresolved'&&!inScope))return;
  if(result===false||result==='unresolved')throw Error('无法唯一确认历史入口，构建读写范围不明 '+build);
  if(!result||!/^\.\.\/[^/]+\.html$/.test(result[0]))throw Error('无法唯一确认历史入口 '+build);
  const folder=build.split('/').slice(0,-1);
  const entry=[...folder.slice(0,-1),result[0].slice(3)].join('/');
  if(!result[1].length||result[1].some(n=>!/^[^/]+\.(js|css)$/.test(n)))throw Error('无法确认历史入口的构建资源');
  const assets=result[1].map(n=>[...folder,n].join('/'));
  if(![entry,build,...assets].every(permitted)||assets.length>32)throw Error('构建路径或数量异常');
  if(new Set(assets).size!==assets.length)throw Error('构建资源重复');
  const html=read(entry);
  const parts=assets.map(name=>{
    const value=read(name),offset=html.indexOf(value);
    if(!value||offset<0||html.lastIndexOf(value)!==offset)throw Error('基线资源无法唯一定位 '+name);
    return {name,offset,size:value.length};
  }).sort((a,b)=>a.offset-b.offset);
  let cursor=0;
  const gaps=parts.map(({offset,size})=>{
    if(offset<cursor)throw Error('基线资源重叠');
    const length=offset-cursor;
    cursor=offset+size;
    return length;
  });
  const set={build,entry,assets:parts.map(p=>p.name),gaps,
    sizes:Object.fromEntries([build,entry,...assets].map(n=>[n,Buffer.byteLength(read(n))])),
    pins:Object.fromEntries([build,entry,...assets].map(n=>[n,digest(read(n))]))};
  set.shell=templateHash(set,read);
  return set;
}

function templateHash(set,read){
  const html=read(set.entry);
  let cursor=0;
  const shell=[];
  for(const [i,name] of set.assets.entries()){
    const value=read(name),start=cursor+set.gaps[i];
    if(!value||!html.startsWith(value,start))throw Error('入口未同步构建 '+name);
    shell.push(html.slice(cursor,start));
    cursor=start+value.length;
  }
  shell.push(html.slice(cursor));
  return digest(JSON.stringify(shell));
}

// 仅支持纯文本字段。原稿用 data-steer-values 声明含当前值的 JSON 数组。
// 标签及属性整体冻结，声明不明确或混有其他交互属性时交设计评审。
function declaredValues(open){
  const match=/^<(?:p|span|td|li|small|output)(?:\s+for="([\w-]+)")?\s+data-steer-values='([^'<>&]+)'\s*>$/.exec(open);
  if(!match||match[2].length>4096)return;
  let values;
  try{values=JSON.parse(match[2]);}catch{return;}
  if(!Array.isArray(values)||values.length<2||values.length>64||
     values.some(v=>typeof v!=='string'||!v.trim()||v!==v.trim()||/[<>&\x00-\x1f]/.test(v)))return;
  return {values:values.map(digest),control:match[1]&&digest(match[1])};
}

// 只有能证明是静态排版的元素才可忽略。未知控件和扩展属性无需猜测脚本行为。
const staticLayout=new Set([
  'main','section','article','aside','header','footer','div','p','span','small','output',
  'h1','h2','h3','h4','h5','h6','strong','em','b','i','br','hr','ul','ol','li',
  'table','thead','tbody','tfoot','tr','th','td'
]);
function plainLayout(tag,open){
  return staticLayout.has(tag)&&/^<[a-z0-9]+(?:\s+(?:id|class|lang|dir)=(?:"[^"]*"|'[^']*'))*\s*\/?>$/i.test(open);
}

// 逐个读取简单链接属性，避免把说明文字中的 href 或单独的 id 当成跳转依据。
function staticAttributes(open,offset,allowed){
  const attribute=/[\t\n\f\r ]+([a-z]+)[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+))/iy;
  const attrs=new Map();
  attribute.lastIndex=offset;
  while(attribute.lastIndex<open.length){
    const start=attribute.lastIndex;
    const match=attribute.exec(open);
    if(!match){
      if(!/^[\t\n\f\r ]*>$/.test(open.slice(start)))return;
      break;
    }
    const key=match[1].toLowerCase();
    if(!allowed.has(key)||attrs.has(key))return;
    attrs.set(key,match[2]??match[3]??match[4]);
  }
  return attrs;
}

const linkAttributes=new Set(['href','id','class','title','lang','dir','target','rel']);
const buttonAttributes=new Set(['id','class','title','lang','dir','type','onclick']);

// 只采信已知简单属性。不能确认是否可操作的按钮仍计数，但不能用子文字证明操作。
function staticButton(open){
  const attrs=staticAttributes(open,'<button'.length,buttonAttributes);
  if(!attrs||!['button','submit','reset'].includes((attrs.get('type')??'submit').toLowerCase()))return;
  return {id:attrs.get('id')};
}

function staticLink(open){
  const attrs=staticAttributes(open,'<a'.length,linkAttributes);
  const target=attrs?.get('href')?.trim();
  if(!target||target==='#'||/^[^/?#]*&|[\x00-\x1f]/.test(target))return;
  const url=URL.parse(target,'https://example.invalid/');
  if(url&&['http:','https:'].includes(url.protocol))return {id:attrs.get('id')};
}

// 只用能确认的可见文字证明操作名称。数字引用按码点还原一次，
// 未解析的命名引用不作证据，避免把实体拼写当成页面文字。
function hasControlText(raw){
  const text=raw.replace(/&(?:#(?:[xX]([\da-fA-F]+)|(\d+))|[a-zA-Z][a-zA-Z0-9]*);?/g,(_,hex,decimal)=>{
    if(!hex&&!decimal)return '';
    const point=Number.parseInt(hex||decimal,hex?16:10);
    return point<=0x10ffff?String.fromCodePoint(point):'';
  });
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(text.replace(/\p{Default_Ignorable_Code_Point}/gu,''));
}

// 无构建程序时只接受可静态核对的局部正文编辑。保留标签、属性、脚本、导航和操作全文。
// 仅保存摘要，旧记录缺少证据或结构超出支持范围时仍可原样交回。
function staticShell(html){
  const tags=/<(\/?)([a-z][\w:-]*)(?:[^<>"']|"[^"]*"|'[^']*')*>/iy;
  const stack=[],fields=[],hash=createHash('sha256');
  const identities={};
  const areas=[{id:0}];
  let uncertainDepth,declaration,activeControl,nextArea=0,navigation=false,main=false,cursor=0,locked=0;
  while(cursor<html.length){
    const start=html.indexOf('<',cursor);
    if(start<0)break;
    const text=html.slice(cursor,start);
    if(stack.includes('nav')&&text.trim())navigation=true;
    const area=areas.at(-1);
    const editable=!locked&&stack.includes('main')&&['p','span','td','li','small','output'].includes(stack.at(-1))&&
      !stack.some(t=>['nav','a','button','label','header','footer','h1','h2','h3','h4','h5','h6','summary','select'].includes(t));
    // 固定首个标题或正文，其余可编辑段按出现顺序逐段核对。
    const heading=stack.includes('main')&&/^h[1-6]$/.test(stack.at(-1))&&
      !stack.some(t=>['nav','a','button','footer'].includes(t));
    if(activeControl&&hasControlText(text))activeControl.area.named=true;
    const group=stack.includes('nav')?'导航':heading?'标题':stack.some(t=>['button','a','label','select'].includes(t))?'控件':'';
    if(group&&text.trim())identities[group]=digest((identities[group]||'')+text);
    if(area.anchored&&editable&&text.trim()){
      if(fields.length>=256)return;
      const full=digest(text);
      const allowed=declaration?.values.includes(full)&&html.startsWith('</'+stack.at(-1)+'>',start)?declaration.values:undefined;
      fields.push({full,path:stack.join('/'),area,allowed,control:declaration?.control});
      hash.update('\0');
    }else hash.update(text);
    if((heading||editable)&&/[\p{L}\p{N}]/u.test(text))area.anchored=true;
    declaration=undefined;
    if(html.startsWith('<!--',start)){
      const end=html.indexOf('-->',start+4);
      if(end<0)return;
      cursor=end+3;
    }else if(html.slice(start,start+15).toLowerCase()==='<!doctype html>'){
      cursor=start+15;
    }else{
      tags.lastIndex=start;
      const match=tags.exec(html);
      if(!match)return;
      const tag=match[2].toLowerCase();
      cursor=tags.lastIndex;
      if(match[1]){
        if(['section','article','aside'].includes(tag))areas.pop();
        if(activeControl?.depth===stack.length)activeControl=undefined;
        if(uncertainDepth===stack.length)uncertainDepth=undefined;
        if(locked===stack.length)locked=0;
        if(stack.pop()!==tag)return;
      }else if(['script','style','title','textarea'].includes(tag)){
        if(stack.includes('main')&&!stack.includes('nav'))area.uncertain=true;
        const end=html.indexOf('</'+tag+'>',cursor);
        if(end<0)return;
        cursor=end+tag.length+3;
      }else{
        if(['template','svg','math','noscript','iframe','xmp','plaintext'].includes(tag)||stack.length>128)return;
        if(tag==='main'){
          if(main)return;
          main=true;
        }
        // 每个控件只在开始标签计数。文字可分段或嵌套，无名控件也会造成归属歧义。
        const inContent=(tag==='main'||stack.includes('main'))&&!stack.includes('nav')&&tag!=='nav';
        const link=tag==='a'&&staticLink(match[0]);
        const nativeControl=['button','input','select'].includes(tag)||!!link;
        const values=declaredValues(match[0]);
        const uncertain=inContent&&!nativeControl&&!values&&!plainLayout(tag,match[0]);
        if(inContent&&nativeControl){
          area.controls=(area.controls||0)+1;
          if(tag==='button'||tag==='a'){
            const control=link||staticButton(match[0]);
            if(control){
              activeControl={area,depth:stack.length+1};
              if(control.id)area.controlId=digest(control.id);
            }else area.uncertain=true;
          }else if(tag==='input'){
            // 仅明确带文字的简单输入式按钮可单独作为依据。
            const input=/^<input\s+type="(?:button|submit|reset)"\s+value="([^"]*)"\s*\/?>$/i.exec(match[0]);
            area.named=!!input&&hasControlText(input[1]);
          }
        }
        if(!/^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/.test(tag)){
          if(['section','article','aside'].includes(tag))areas.push({id:++nextArea});
          // 同级标题开始新的内容范围，不能借用其他标题下的操作。
          if(/^h[1-6]$/.test(tag)&&stack.includes('main')&&!stack.includes('nav')){
            areas[areas.length-1]={id:++nextArea};
          }
          // 包含新标题的交互容器仍影响标题下的字段，独立分区内的操作不影响外层。
          if(uncertain&&!uncertainDepth)uncertainDepth=stack.length+1;
          if(inContent&&uncertainDepth)areas.at(-1).uncertain=true;
          stack.push(tag);
          declaration=values;
          if(!declaration&&!locked&&/\s(?:role|tabindex|on\w+|contenteditable|data-[-\w]+)\b/i.test(match[0]))locked=stack.length;
        }else if(uncertain)area.uncertain=true;
      }
    }
    hash.update(html.slice(start,cursor));
  }
  if(!stack.length&&fields.length&&navigation&&main&&!html.includes('\0')){
    return {version:3,identities,structure:hash.update(html.slice(cursor)).digest('hex'),fields};
  }
}

// 冻结结构包括标题、导航、控件的属性与文字。修改只能落在同一处正文。
function textDifference(base,current){
  if(base?.version!==3||!Array.isArray(base.fields))return '冻结原稿缺少正文位置和控件依据';
  if(!current)return '改稿无法定位完整导航、正文和操作';
  for(const part of ['导航','标题','控件']){
    if(base.identities?.[part]!==current.identities[part])return part+'文字与冻结原稿不同';
  }
  if(base.structure!==current.structure||base.fields.length!==current.fields.length)
    return '固定结构或不可编辑内容变化，冻结可改位置为 '+base.fields.map(f=>f.path).slice(0,4).join('、');
  const changes=[];
  for(const [i,field] of current.fields.entries()){
    const prior=base.fields[i];
    if(!prior?.full||prior.path!==field.path)return '第 '+(i+1)+' 处正文缺少冻结位置';
    if(prior.full!==field.full)changes.push(i);
  }
  if(changes.length!==1)return '正文变化位置为 '+changes.map(i=>i+1).join('、')+'，仅允许一处';
  const index=changes[0],prior=base.fields[index],field=current.fields[index];
  const location='第 '+(index+1)+' 处 '+prior.path;
  const difference=location+' 正文已变更（原稿与改稿摘要 '+prior.full.slice(0,12)+' → '+field.full.slice(0,12)+'）';
  if(prior.area?.uncertain||field.area?.uncertain||prior.area?.controls!==1||field.area?.controls!==1||
     !prior.area.named||!field.area.named||prior.area.id!==field.area.id)
    return difference+'，缺少同一区域唯一可核对的具名控件';
  if(prior.control&&prior.control!==prior.area.controlId)return difference+'，字段引用与本区控件不匹配';
  if(!Array.isArray(prior.allowed)||!prior.allowed.includes(prior.full))
    return difference+'，冻结原稿未明确声明该字段的允许值';
  if(!prior.allowed.includes(field.full))return difference+'，新值不在该字段冻结范围内';
  return '';
}

export function verifySet(set,read){
  if(!set.build){
    const html=read(set.entry);
    if(fileIssue('docs/'+set.entry,html,0,[{prefix:'docs',prototypeSet:set}]))throw Error('入口安全检查失败');
    if(digest(html)!==set.pins[set.entry]){
      const issue=textDifference(set.shell,staticShell(html));
      if(issue)throw Error('历史入口 '+set.entry+' '+issue+'，请设计评审对照冻结原稿复核');
    }
  }
  if(set.build&&digest(read(set.build))!==set.pins[set.build])throw Error('构建基线变化 '+set.build);
  if(set.build&&templateHash(set,read)!==set.shell)throw Error('入口外壳变化 '+set.entry);
  if(set.build&&fileIssue('docs/'+set.entry,read(set.entry),0,[{prefix:'docs',prototypeSet:set}]))throw Error('入口安全检查失败');
  for(const n of set.assets)if(fileIssue("docs/"+n,read(n),0,[{prefix:"docs",prototypeSet:set}]))throw Error('资源安全检查失败 '+n);
}

export function checkSets(repos,files,cwd){
  for(const {prefix,prototypeSet:set} of repos||[]){
    if(!set||!files.some(f=>f.name===prefix+'/'+set.entry))continue;
    verifySet(set,n=>{
      const name=prefix+'/'+n,path=join(cwd,name);
      const info=lstatSync(path);
      if(realpathSync(path)!==path||!info.isFile()||info.nlink!==1||info.size>12*1024*1024)throw Error('资源不可读 '+n);
      const bytes=readFileSync(path),text=bytes.toString('utf8');
      const pin=files.find(f=>f.name===name)?.sha256||set.pins[n];
      if(digest(bytes)!==pin||!Buffer.from(text).equals(bytes))throw Error('资源缺失或摘要变化 '+n);
      return text;
    });
  }
}

export function prototypeRole(config){
  const role=config?.stepType||config?.type;
  return role==='rd.design'&&[3,53,54,58].includes(config.key)||
    ['rd.plan','rd.review'].includes(role)&&config.key===52;
}

// 离线快照同步器会原子替换已构建的页面。仅认可核对过的模板，唯一参数是上级目录的页面名。
// 摘要覆盖除目标声明外的全部源码，变更后必须重新核对写入范围。不能用它单独认定入口。
function snapshotTarget(build,body){
  const lines=body.split('\n');
  const prefix='HTML = HERE.parent / "';
  const index=lines.findIndex(line=>line.startsWith(prefix));
  if(index<0)return;
  const page=lines[index].slice(prefix.length,-1);
  if(!permitted(page)||page.includes('/')||!page.endsWith('.html')||lines[index]!==prefix+page+'"')return;
  lines[index]='';
  if(digest(lines.join('\n'))!=='f6b06955afeed00cab81f94c943671b845f270b8636f4974f06aa1a6a108254b')return;
  return [...build.split('/').slice(0,-2),page].join('/');
}

export function prototypeGuide(repo,names,read){
  // 只在当前冻结文件清单内解析构建关系。未找到构建时，单页仍是固定入口。
  const builds=names.filter(n=>/\.py$/i.test(n));
  // 按支持的目录关系识别候选，避免把其他目录的配置读写工具当作原型构建。
  const folders=new Set();
  for(const name of names){
    if(!/\.(html?|js|css)$/i.test(name))continue;
    folders.add(name.split('/').slice(0,-1).join('/'));
  }
  let selected;
  const snapshots=[];
  for(const build of builds){
    const parts=build.split('/');
    const inScope=folders.has(parts.slice(0,-1).join('/'))||folders.has(parts.slice(0,-2).join('/'));
    // 先按目录识别候选。无法安全读取的候选不能被当作没有构建的静态页。
    if(!permitted(build)){
      if(inScope)throw Error('无法唯一确认历史入口，构建读写范围不明 '+build);
      continue;
    }
    const body=read(build);
    const target=snapshotTarget(build,body);
    if(target){
      snapshots.push({build,target});
      continue;
    }
    const set=prototypeSet(build,n=>{
      if(n===build)return body;
      if(!names.includes(n))throw Error('缺少已检出的原型依赖 '+n);
      return read(n);
    },inScope);
    if(!set)continue;
    if(selected)throw Error('多个原型入口，请核对目标端和版本');
    selected=set;
  }
  for(const {build,target} of snapshots){
    if(!selected||selected.entry!==target||!build.includes('/')){
      throw Error('无法唯一确认历史入口，构建读写范围不明 '+build);
    }
  }
  if(!selected){
    const pages=names.filter(n=>/\.html?$/i.test(n));
    if(pages.length>1||pages.length&&!permitted(pages[0]))throw Error('无法唯一确认历史入口，请核对项目和版本');
    if(pages.length){
      const entry=pages[0],html=read(entry);
      selected={entry,assets:[],shell:staticShell(html),pins:{[entry]:digest(html)},sizes:{[entry]:Buffer.byteLength(html)}};
    }
  }
  if(!selected)return '尚未识别构建关系，先查历史入口和版本，确认没有历史原型才可按生产建立。';
  repo.prototypeSet=selected;
  return '沿用冻结原型 '+repo.prefix+'/'+selected.entry+' 版本 '+repo.before+
    '。保持导航和外壳，按生产同状态对照，禁止另做演示页。设计改源码后重建，评审只读。构建和资源摘要 '+JSON.stringify(selected.pins);
}
