// 沙箱内的预检只读当前工作区，不复制凭据、仓库地址或平台回执。最终交付仍由 Worker 独立核验。
import {createHash} from 'node:crypto';
import {lstatSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

export const permitted=name=>typeof name==='string'&&/^[\p{L}\p{N}_-][\p{L}\p{N}._ /-]*\.(?:md|txt|json|html|css|java|ts|jsx|js|mjs|tsx|sql|xml|go|py|rs|swift|kt|kts|vue|scss|sh|rb|c|cpp|h|yml|yaml|toml|properties|gradle|png|jpg|jpeg|webp|svg|docx|woff2)$/u.test(name)&&
  !name.includes('..')&&!name.includes('/.')&&!name.includes('//');

// 报错只标清单序号，不将未经核验的路径或内容写入工作台。
export function manifestIssues(files,result,repos,handoff){
  if(!Array.isArray(files)||!files.length||files.length>160)return ['清单须包含 1 至 160 项'];
  const seen=new Set(),issues=[];
  for(const [index,entry] of files.entries()){
    const name=entry?.name, label='清单第 '+(index+1)+' 项';
    if(!permitted(name)){
      issues.push(label+'路径或格式不支持，纯文本资料可另存 .txt');
      continue;
    }
    const repo=repos.find(r=>name.startsWith(r.prefix+'/'));
    if(name===result||handoff&&name==='steer-progress.md'||seen.has(name)){
      issues.push(label+'重复或列入内部文件');
    }else if(!repo&&!/^[^/]+[.](?:md|txt|json)$/.test(name)){
      issues.push(label+'不在对应仓库目录');
    }else if(repo?.kind==='docs'&&!/\.(md|txt|html|css|json|svg|png|jpe?g|webp|docx|woff2)$/i.test(name)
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

export function implementationIssue(manifest,repos,correction){
  let body;
  try{body=JSON.parse(manifest.evidence)}catch{return '开发证据请使用 JSON 字符串';}
  if(!['implemented','blocked','notApplicable'].includes(body?.implementation)||
     typeof body.detail!=='string'||body.detail.trim().length<8)return '请填写 implementation 和具体核验依据 detail';
  if(body.implementation==='notApplicable'&&correction)return '返工不得声明本岗位不涉及';
  if(body.implementation==='implemented'&&!manifest.files.some(f=>repos.some(r=>
    r.kind==='code'&&f.name.startsWith(r.prefix+'/')&&implementationFile(f.name.slice(r.prefix.length+1)))))
    return '请列出本轮代码实现文件，无法完成时填 blocked 并说明缺口';
}

function checkLocal({result,repos,handoff,event,task,inputs,review,codeDelivery,correction,codeReview,kickoff,canBlock,choices}){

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
    if(manifest?.event!==event||manifest?.task!==task||typeof manifest.evidence!=='string'||
       manifest.evidence.trim().length<8)throw Error();
  }catch{return ['请核对结果 JSON、任务、事件、证据及 64 KiB 限制'];}
  const issues=manifestIssues(manifest.files,result,repos,handoff);
  const blocked=canBlock&&explicitBlock(manifest);
  if(!blocked&&!issues.length&&codeDelivery){
    const issue=implementationIssue(manifest,repos,correction);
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
  let bytes=0;
  for(const [index,entry] of manifest.files.entries()){
    try{
      const body=read(entry.name,12*1024*1024-bytes);
      const issue=choices&&alignmentFileIssue(body);
      if(issue)issues.push(issue);
      bytes+=body.length;
      if(createHash('sha256').update(body).digest('hex')!==entry.sha256)issues.push('清单第 '+(index+1)+' 项摘要不符');
    }catch{issues.push('清单第 '+(index+1)+' 项不可读或超过 12 MiB 总量限制');}
  }
  return issues;
}

export function installPreflight({cwd,name,event,task,repos=[],input,readSet}){
  const options={result:name,event,task,handoff:!!input.handoff,kickoff:input.kickoff===true,canBlock:canReportBlock(input),
    repos:repos.map(({kind,prefix})=>({kind,prefix}))};
  options.codeDelivery=input.codeDelivery===1;
  options.correction=Number.isInteger(input.returnToReview);
  options.codeReview=input.codeReview===1;
  options.choices=restartChoices(input);
  if(readSet)options.inputs=readSet.index.map(row=>row.event);
  if(input.handoff&&((input.config?.key===51&&input.review?.mode==='revise')||
    (input.config?.key===50&&input.review?.mode==='verify'))){
    options.review={count:input.review.items.length,verify:input.review.mode==='verify'};
  }
  const script=readFileSync(new URL('./development-preflight.mjs',import.meta.url),'utf8')+
    '\nconst errors=checkLocal('+JSON.stringify(options)+');\n'+
    "if(errors.length){console.error(errors.join('\\n'));process.exitCode=1;}else console.log('清单预检通过，待 Worker 独立核验');\n";
  writeFileSync(join(cwd,'.steer-check.mjs'),script,{mode:0o400,flag:'wx'});
  return '结果 JSON 写好后在本轮工作区运行 node .steer-check.mjs。按提示在本轮修正文件格式、引用及摘要，再次预检。不得修改或交付预检工具，不得改名伪装不支持的文件。差异和校验表等纯文本请用 .txt，保留原件。resolution.open 只列本轮诉求中的缺口，任何未解决项须对应待落实答复。历史状态和范围外的限制应完整保留在正文及依据。预检无法完成时说明缺口。';
}
