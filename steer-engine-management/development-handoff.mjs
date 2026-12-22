import {checkSets,fileIssue,manifestIssues,resolutionIssue,canReportBlock,explicitBlock,missingSummary} from './development-preflight.mjs';
// 仅通过平台签发的同任务清单读取历史，禁止按模型给出的路径或运行编号查找。
import {renameSync,readFileSync,writeFileSync,realpathSync,lstatSync,mkdtempSync,mkdirSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join,relative} from 'node:path';
import {reviewGuide} from './rd-review-input.mjs';
import {digest,pack,unpack} from './development-bundle.mjs';
import {DeliveryError,changedFiles} from './development-github.mjs';

const eventId=/^[1-9]\d{0,18}$/;
export function history(dir,input) {
  if(!input?.handoff)return;
  const known=new Map(input.previous.map(row=>[row.event,row]));
  for(const item of input.ledger){
    if(!item.digest)continue;
    const previous=known.get(item.event);
    if(previous){
      if(digest(previous.output)!==item.digest)throw Error('近期交接摘要不匹配');
      continue;
    }
    if(!eventId.test(item.run)||!eventId.test(item.event))throw Error('交接编号错误');
    const record=JSON.parse(readFileSync(join(dir,'proof-'+item.run+'.json'),'utf8'));
    if(record.event!==item.event||record.worker!==item.worker||digest(record.output)!==item.digest)
      throw Error('前序交付记录不匹配');
    known.set(item.event,record);
    input.previous.push({archive:true,step:item.step,event:item.event,attempt:item.attempt,output:record.output});
  }
}

export function exhausted(payload){
  return payload?.outcome==='failed' &&
    /insufficient_quota|quota (?:has been )?exceeded|exceeded your current quota|usage limit (?:reached|exceeded)|hit your usage limit|insufficient (?:credits|balance)|credit balance is too low|(?:余额|额度|配额|用量)(?:已)?(?:不足|用尽|耗尽|超限|达到上限)/i.test(payload.error||'');
}

function safeBytes(path,limit){
  const stat=lstatSync(path);
  if(!stat.isFile()||stat.nlink!==1||stat.size>limit||realpathSync(path)!==path)throw Error('交接文件边界错误');
  return readFileSync(path);
}

// 旧工作区只作取证，永不覆盖新检出的分支。跨节点仅交接允许交付的文本改动。
export async function checkpoint(scope,permitted,sensitive){
  const changes=await changedFiles(scope).catch(()=>null);
  if(!changes)return null;
  const names=['steer-progress.md',...changes];
  const grouped=scope.repos?.some(r=>r.prototypeSet);
  if(grouped){
    // 把未改的依赖一起装入只读包。任何遗漏均不得交回部分原型。
    for(const {prefix,prototypeSet:set} of scope.repos){
      if(!set||!names.some(n=>n.startsWith(prefix+'/')))continue;
      for(const path of [set.entry,...set.assets]){
        const full=prefix+'/'+path;
        if(!names.includes(full))names.push(full);
      }
    }
    if(names.length>80)return null;
  }
  let remaining=grouped?4*1024*1024:512*1024;
  const files=[];
  for(const name of names.slice(0,80)){
    if(!permitted(name)||/(?:^|\/)(?:credentials?|secrets?|application[-.]|config\.|id_rsa)|\.(?:png|jpe?g|webp|docx|woff2|properties|ya?ml)$/i.test(name))continue;
    try{
      const bytes=safeBytes(join(scope.cwd,name),remaining);
      const content=bytes.toString('utf8');
      // 成套交接和草稿共用源码扫描。任一改件不安全就拒绝整包。
      if(grouped&&fileIssue(name,content,0,scope.repos))return null;
      if(!bytes.length||!Buffer.from(content).equals(bytes)||content.includes('\0')||(!grouped&&sensitive.test(content)))continue;
      files.push({name,content,sha256:digest(bytes)});
      remaining-=bytes.length;
    }catch{/* 删除、过大或不安全的文件留在原工作区。 */}
  }
  if(!files.length)return null;
  if(grouped){
    const changed=files.filter(f=>f.name!=='steer-progress.md');
    if(changed.length!==names.length-1||manifestIssues(changed,'',scope.repos,false).length)return null;
    try{checkSets(scope.repos,changed,scope.cwd);}catch{return null;}
  }
  const bundle=pack(files);
  if(scope.doc&&eventId.test(scope.event)){
    const data={task:scope.task,step:scope.input.step,event:scope.event,bundle};
    store(scope.doc,'draft-'+scope.event,JSON.stringify(data));
  }
  return bundle;
}

// 传输失败后，仅允许同任务同一步显式重试读取原节点的受限草稿。
export function localDraft(doc,input){
  const event=input.handoff?.resumeFrom;
  if(!eventId.test(event)||input.previous.some(r=>r.event===event))return;
  let data;
  try{data=JSON.parse(safeBytes(join(doc,'draft-'+event+'.json'),16*1024*1024))}
  catch(e){if(e.code==='ENOENT')return;throw e;}
  if(data.task!==input.task||data.event!==event||data.step!==input.step)throw new DeliveryError('草稿归属不符');
  input.previous.push({event,step:input.step,draft:true,archive:true,
    output:JSON.stringify({files:unpack(data.bundle),summary:'原节点未验收草稿，先核对基线和剩余事项'})});
}

export function prepareHandoff(scope,job,inputs,pullRequestReviews){
  const {input,cwd,event,doc}=scope;
  if(!input.handoff)return;
  if(input.handoff.resumeFrom&&!inputs.some(group=>group.draft)){
    job.rule.prompt+='\n本轮无可传输草稿，核对远端与已验收清单，无法确认上次写入时停止并申请核对。';
  }
  const dir=mkdtempSync(join(cwd,'.steer-input-'));
  const index=[];
  const files=[];
  for(const group of inputs){
    if(!eventId.test(group.event))throw new DeliveryError('交接事件无效');
    const folder=join(dir,group.event);
    mkdirSync(folder,{mode:0o700});
    const entries=[];
    for(const {path,name,sha256} of group.files){
      const local=join(folder,name);
      mkdirSync(join(local,'..'),{recursive:true,mode:0o700});
      const content=safeBytes(path,12*1024*1024);
      if(digest(content)!==sha256)throw new DeliveryError('交接内容已改变');
      writeFileSync(local,content,{mode:0o400,flag:'wx'});
      entries.push({name,sha256});
      files.push({local,sha256});
    }
    index.push({event:group.event,step:group.step,draft:group.draft,summary:group.summary,
      evidence:group.evidence,resolution:group.resolution,files:entries});
  }
  const manifest=join(dir,'index.json');
  const data=JSON.stringify({task:input.task,event,ledger:input.ledger,inputs:index,pullRequestReviews},null,2);
  writeFileSync(manifest,data,{flag:'wx',mode:0o400});
  files.push({local:manifest,sha256:digest(data)});
  scope.readSet={index,files};
  if(pullRequestReviews)job.rule.prompt+=reviewGuide(pullRequestReviews);
  job.rule.prompt+='\n'+input.handoff.instructions+'\n交接索引 '+relative(cwd,manifest)+
    '。交接文件位于索引同目录/<event>/<name>。在本轮结果 JSON 顶层增加 handoff 数组，按索引 inputs 顺序每项写 {event:字符串,note:具体依据及对本步的影响或不适用原因，至少8字}，无输入填 []。'+
    '每完成一项更新工作区根目录 steer-progress.md，注明完成、未完成和验证情况。交接目录及进度草稿不列入交付。';
  if(isRevision(input))job.rule.prompt+='\n修改与复审的结果 JSON 顶层还需 resolution:{request:结合问答还原的完整诉求,change:变更的正文文件及位置和实际差异,basis:真实依据及验收结果或具体缺口,open:未解决事项字符串数组}，前三项各8至200字。未闭环时将缺口写入 open 和逐条答复的待落实项，复审同步写入 evidence 中的 gate.blockers 或 gate.question。';
  if(isRevision(input)&&canReportBlock(input))job.rule.prompt+='\n若缺少执行条件或必须本人决定，显式填写 outcome 为 blocked 或 needs_input，在 summary 和最终首行说明原因，保留 evidence、核验文件和 handoff，可省略 resolution、answers 和 gate。已完成评审发现问题仍应逐条答复。';
  if(scope.repos){
    const state={event,task:input.task,step:input.step,workspace:relative(join(doc,'..','..'),cwd),
      ...(input.branchPolicy?.branchTask&&{branchTask:input.branchPolicy.branchTask}),
      repos:scope.repos.map(r=>({prefix:r.prefix,base:r.before}))};
    store(doc,'work-'+event,JSON.stringify(state));
  }
}

function store(dir,name,record){
  const tmp=join(dir,'.'+randomUUID());
  writeFileSync(tmp,record,{mode:0o400,flag:'wx'});
  renameSync(tmp,join(dir,name+'.json'));
}

function isRevision(input){
  return input.config.key===51&&input.review?.mode==='revise'||input.config.key===50&&input.review?.mode==='verify';
}

function revision(scope,manifest,index,files){
  const {input}=scope;
  if(!isRevision(input))return;
  if(canReportBlock(input)&&explicitBlock(manifest)){
    if(missingSummary(manifest.summary))throw new DeliveryError('请在 summary 中说明无法继续的原因');
    return;
  }
  const info=manifest.resolution;
  const issue=resolutionIssue(manifest,input.review.items.length,input.feedback);
  if(issue)throw new DeliveryError(issue);
  if(input.config.key===51){
    const old=index.filter(r=>!r.draft).flatMap(row=>row.files);
    const main=name=>/\.(md|docx)$/i.test(name)&&!/(?:评审|复审|review|变更记录|修订说明)/i.test(name.split('/').at(-1));
    const named=name=>/需求|规格|requirements?|specification|prd/i.test(name.split('/').at(-1));
    const changed=files.some(f=>main(f.name)&&(!input.githubDelivery||f.name.startsWith('docs/'))&&
      (named(f.name)||old.some(d=>main(d.name)&&d.name===f.name))&&!old.some(d=>d.sha256===f.sha256));
    if(!changed&&!info.open.length)throw new DeliveryError('需求修改必须交付有变更的需求正文，不能只交复审说明');
  }
  return {request:info.request,change:info.change,basis:info.basis,open:info.open};
}

export function confirmHandoff(scope,manifest,files,outcome){
  if(!scope.input.handoff)return;
  const {index,files:copies}=scope.readSet;
  const notes=manifest.handoff;
  if(!Array.isArray(notes)||notes.length!==index.length||index.some((row,i)=>
    notes[i]?.event!==row.event||typeof notes[i].note!=='string'||notes[i].note.trim().length<8||
    notes[i].note.length>500)||new Set(notes.map(n=>n.note.trim())).size!==notes.length)
    throw new DeliveryError('请逐项核对交接材料并分别记录依据');
  for(const entry of copies){
    if(digest(safeBytes(entry.local,12*1024*1024))!==entry.sha256)throw new DeliveryError('交接副本发生变化');
  }
  const resolution=revision(scope,manifest,index,files);
  // 仅重试交付会重建摘要。保存原始状态，不能把「待你处理」包装成成功。
  const record=JSON.stringify({event:scope.event,version:scope.input.handoff.version,notes,resolution,outcome});
  store(scope.doc,'read-'+scope.event,record);
  return {digest:digest(record),steps:scope.input.ledger.length,version:scope.input.handoff.version,resolution};
}
