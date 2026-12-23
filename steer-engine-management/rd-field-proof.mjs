import {toolCommand} from './rd-request.mjs';
// 宿主验收器单向交回脱敏实测。模型不接触目录、随机请求号、测试器或凭据。
import {createHash,randomBytes} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,mkdirSync,openSync,readSync,realpathSync,
  renameSync,writeFileSync} from 'node:fs';
import {isAbsolute,join,sep} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {DeliveryError} from './development-github.mjs';
import {qualityRules,sensitive} from './development-preflight.mjs';
import {verificationStep} from './rd-frontend.mjs';

const prepared=new WeakMap();
const lifetime=24*60*60*1000;
const hash=object=>createHash('sha256').update(JSON.stringify(object)).digest('hex');
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const oid=/^[a-f0-9]{40}$/;
const blocked='缺少本版有效的独立实测回执，请保留原验收项，未推送';
function requireProof(condition){
  if(!condition)throw new DeliveryError(blocked);
}

function enabled(scope){
  const i=scope.input,q=i?.quality;
  return !!scope.draftWorker&&!scope.inquiry&&i?.mode==='auto'&&i.githubDelivery===true&&i.handoff&&
    i.branchPolicy?.skill==='@role/steer-branch-integration'&&verificationStep(i)&&
    !i.migration&&!i.analysis&&!i.alignment&&!i.kickoff&&!i.inquiry&&!i.deliveryOnly&&
    q?.version===1&&q.kind==='general'&&Array.isArray(q.due)&&q.due.some(t=>t?.live===true);
}

// 只收单行观察，拒绝控制符、地址、凭据、脚本片段与未执行说明。原文还要通过常规清单核验。
const unsafe=/(?:\b(?:Bearer|Basic|password|passwd|token|secret|session|api[ _-]?key|authorization|cookie|private key)\b|密码|口令|密钥|令牌|凭据|账号[：:]|账户[：:]|https?:|www\.|(?:\d{1,3}\.){3}\d{1,3}|\d{11}|[a-z0-9_-]{24}|sk-[\w-]{10}|gh[pousr]_|github_pat_|AKIA|ASIA[A-Z0-9]{16}|xox[baprs]-|eyJ[\w-]+\.|(?:^|\s)(?:sudo|curl|wget|bash|zsh|sh|python\d*|node|powershell|cmd|rm|eval|exec|chmod|ssh)\s)/iu;
const negative=/模拟|替身|合成|离线|桩服务|未联调|待联调|待实测|未接入|未授权|未真机|未测|未实测|未验证|未执行|尚未|待测|未通过|未能|未连接|无法|缺少|排期|已安排|待验证|仅计划|缺设备|尚无|待执行|未实现|失败|报错|不通过|缺陷|待修复|待决定|需要修复|请决定|\b(?:mock\w*|simulat\w*|offline|stub|fail\w*|skipped|pending|unverified|not (?:run|tested|executed|verified|passed))\b/iu;
function label(title,index){
  requireProof(typeof title==='string'&&title.trim()&&title.length<=100);
  const name=title.normalize('NFKC');
  const plain=/^[\p{L}\p{M}\p{N} ，。！？、“”‘’（）《》【】「」；：,.+()×:%·_#&/—–‐-]+$/u.test(title);
  return plain&&!sensitive.test(name)&&!unsafe.test(name)&&
    !/(?:^|\s)\/|\/\/|\b[\w.-]+\.(?:com|net|org|io|cn|dev|invalid|test)\b/i.test(name)?title:'第'+index+'项';
}
function text(value,min,max){
  requireProof(typeof value==='string'&&value.length>=min&&value.length<=max&&value===value.trim()&&
    /^[\p{L}\p{M}\p{N} ，。！？、“”‘’（）《》【】「」；：,.+()×:%·_-]+$/u.test(value)&&
    !sensitive.test(value)&&!unsafe.test(value.normalize('NFKC'))&&
    !negative.test(value.normalize('NFKC')));
  return value;
}

// 未完成的本轮反馈可能更新 action。使用原始到期编号、标题和配对关系，不以轮次或反馈作身份。
function binding(scope){
  const i=scope.input,heads=i.branchPolicy.heads;
  const requirement=i.workDraft?.requirementId??'';
  requireProof(qualityRules(i)&&scope.task===i.task&&uuid.test(i.task)&&/^[1-9]\d{0,18}$/.test(scope.event)&&
    Number.isSafeInteger(i.step)&&i.step>=0&&typeof requirement==='string'&&/^\d{0,19}$/.test(requirement)&&
    scope.repos?.length&&heads?.length===scope.repos.length&&i.repositories?.length===scope.repos.length);
  const repos=scope.repos.map((r,n)=>{
    const expected=i.repositories[n];
    requireProof(['docs','code'].includes(r.kind)&&r.kind===expected.kind&&r.path&&r.path===expected.path&&
      r.branch&&r.branch===expected.branch&&heads[n][1]===r.before&&oid.test(r.before)&&oid.test(r.base)&&
      (r.tree===undefined||oid.test(r.tree)));
    return {kind:r.kind,identity:hash([r.path,r.branch]),head:r.before,base:r.base,tree:r.tree??''};
  });
  const due=[];
  for(const row of i.quality.due.filter(t=>t.live)){
    for(const item of [row,...(row.pairedCheck?[row.pairedCheck]:[])]){
      requireProof(typeof item.id==='string'&&uuid.test(item.id)&&!due.some(d=>d.id===item.id));
      due.push({id:item.id,title:label(item.title,due.length+1),titleHash:hash(item.title),pairedWith:item===row?'':row.id});
    }
  }
  const revision=i.branchPolicy.branchTask;
  return {task:i.task,step:i.step,template:i.config.key,requirement,repos,due,
    ...(revision&&revision!==i.task&&{branchTask:revision})};
}

function checkedDirectory(path,mode){
  const s=lstatSync(path);
  requireProof(s.isDirectory()&&s.uid===process.getuid()&&!(s.mode&mode)&&realpathSync(path)===path);
}
function directory(scope,create){
  const {home,cwd}=scope;
  requireProof(isAbsolute(home)&&isAbsolute(cwd)&&realpathSync(cwd)===cwd);
  checkedDirectory(home,0o022);
  const parent=join(home,'steer-node'),dir=join(parent,'field-proof');
  requireProof(!dir.startsWith(cwd+sep)&&!cwd.startsWith(dir+sep)&&dir!==cwd);
  for(const path of [parent,dir]){
    if(create){
      try{mkdirSync(path,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
    }
    checkedDirectory(path,path===dir?0o077:0o022);
  }
  return dir;
}

function regular(stat){
  requireProof(stat.isFile()&&stat.uid===process.getuid()&&stat.nlink===1&&
    (stat.mode&0o7777)===0o600&&stat.size>0&&stat.size<=16384);
}
function read(path){
  let before;
  try{before=lstatSync(path);}catch(error){if(error.code==='ENOENT')return;throw error;}
  regular(before);
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=fstatSync(fd);
    regular(stat);
    requireProof(stat.dev===before.dev&&stat.ino===before.ino&&stat.size===before.size);
    const data=Buffer.alloc(stat.size+1);
    requireProof(readSync(fd,data)===stat.size);
    const raw=new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(0,stat.size)).trim();
    const value=JSON.parse(raw);
    // 紧凑 JSON 避免重复键、歧义数值以及非规范转义。
    requireProof(value&&JSON.stringify(value)===raw);
    return value;
  }finally{closeSync(fd);}
}
const write=(path,doc)=>writeFileSync(path,JSON.stringify(doc),{flag:'wx',mode:0o600});
function request(dir,scope,create){
  const frozen=binding(scope),key=hash(frozen),path=join(dir,key+'.request.json');
  const doc=read(path),now=Date.now();
  if(doc){
    const {version,key:stored,nonce,issuedAt,expiresAt,...payload}=doc;
    requireProof(version===1&&stored===key&&hash(payload)===key&&/^[a-f0-9]{64}$/.test(nonce)&&
      Number.isSafeInteger(issuedAt)&&issuedAt>0&&issuedAt<=now&&expiresAt===issuedAt+lifetime);
    const claim=read(join(dir,nonce+'.claim.json'));
    if(expiresAt>now&&(!claim||claim.event===scope.event))return {doc,issued:false};
  }
  requireProof(create);
  const nonce=randomBytes(32).toString('hex');
  const next={version:1,key,nonce,issuedAt:now,expiresAt:now+lifetime,...frozen};
  const temp=join(dir,nonce+'.tmp');
  write(temp,next);
  renameSync(temp,path);
  return {doc:next,issued:true};
}

function exact(row,fields){
  requireProof(row&&Object.keys(row).length===fields.length&&fields.every(k=>Object.hasOwn(row,k)));
}
function evidence(doc,result){
  exact(result,['version','key','nonce','observedAt','expiresAt','items']);
  const {version,key,nonce,observedAt,expiresAt,items}=result,now=Date.now();
  requireProof(version===1&&key===doc.key&&nonce===doc.nonce&&Number.isSafeInteger(observedAt)&&
    observedAt>=doc.issuedAt&&observedAt<=now&&Number.isSafeInteger(expiresAt)&&expiresAt>now&&
    expiresAt<=doc.expiresAt&&Array.isArray(items)&&items.length===doc.due.length);
  const observations=new Set(),values=new Map();
  for(const item of items){
    exact(item,['id','passed','environment','observation']);
    const {id,passed,environment,observation}=item;
    requireProof(passed===true&&!values.has(id)&&doc.due.some(d=>d.id===id));
    const normalized=text(observation,8,120).normalize('NFKC').replace(/\s+/g,'');
    requireProof(!observations.has(normalized));
    observations.add(normalized);
    values.set(id,text(environment,2,32)+'｜'+observation);
  }
  const rows=[];
  for(const item of doc.due.filter(d=>!d.pairedWith)){
    const pair=doc.due.find(d=>d.pairedWith===item.id);
    // 配对格式必须使用原题。脱敏替代名不能代替原题，也不向执行器回显被过滤的内容。
    if(pair)requireProof(hash(item.title)===item.titleHash&&hash(pair.title)===pair.titleHash);
    const part=d=>'实测「'+d.title+'」'+values.get(d.id);
    const record=pair?part(item)+'；'+part(pair):values.get(item.id);
    requireProof(record.length<=160);
    rows.push({id:item.id,evidence:record});
  }
  return rows;
}

// 刷新不能重签申请或改用另一份回执。同一事件重传仍须核对领取记录。
function receive(scope,state,dir,doc){
  requireProof(state.event===scope.event&&state.dir===dir&&state.doc===hash(doc));
  const result=read(join(dir,doc.nonce+'.result.json'));
  if(!result){
    requireProof(!state.rows);
    return;
  }
  const rows=evidence(doc,result),digest=hash(result);
  const claim=read(join(dir,doc.nonce+'.claim.json'));
  requireProof(!claim||claim.event===scope.event&&claim.result===digest);
  requireProof(!state.rows||state.result===digest);
  Object.assign(state,{result:digest,rows});
}

// 请求号只在宿主可见。无实测器、过期或输入异常时继续本地测试，绝不回显宿主文件或错误。
export async function prepareFieldProof(scope){
  if(!enabled(scope))return;
  const state={};
  prepared.set(scope,state);
  try{
    const dir=directory(scope,true);
    const {doc,issued}=request(dir,scope,true);
    Object.assign(state,{dir,event:scope.event,doc:hash(doc),deadline:issued?performance.now()+2000:0});
    receive(scope,state,dir,doc);
  }catch{state.invalid=true;}
}

// 与其余工具准备并行留出两秒交接时间。新申请至多补等一次，旧申请只复读，不轮询。
export async function refreshFieldProof(scope,signal){
  const state=prepared.get(scope);
  if(!state||state.invalid)return;
  const refresh=()=>{
    signal?.throwIfAborted();
    try{
      const dir=directory(scope,false);
      const {doc}=request(dir,scope,false);
      receive(scope,state,dir,doc);
    }catch{
      delete state.rows;
      state.invalid=true;
    }
  };
  refresh();
  const remaining=state.deadline-performance.now();
  state.deadline=0;
  if(!state.rows&&!state.invalid&&remaining>0){
    await delay(remaining,undefined,{signal});
    refresh();
  }
}

// 本地测试可能持续数分钟。原轮只复读已冻结的申请，不延长有效期，也不自动采纳或领取。
export async function fieldUpdate(scope,signal,explicit=false){
  const state=prepared.get(scope);
  if(!state)return '';
  const already=!!state.rows;
  await refreshFieldProof(scope,signal);
  if(!explicit&&(!state.rows||already))return '';
  return '\n独立实测回执（与本地检查分开）\n'+fieldInstructions(scope,false)+'\n';
}

export function fieldInstructions(scope,initial=true){
  const state=prepared.get(scope);
  if(!state)return '';
  if(!state.rows)return (state.invalid?'本轮独立实测交接未通过核对。':'节点已申请独立实测，暂未收到本版真实结果。')+
    (initial&&scope.ui&&!state.invalid?'本地检查后，写清单前用 '+toolCommand('ui')+' --field 复读一次。收到本版回执按新结果逐项核对，无需另起一轮。':'')+
    '请完成仍可执行的本地核验，若仍缺回执，说明所缺环境，原编号保留 OPEN，outcome 填 blocked。不可用模拟、历史、补充说明或自行编写的结果代替。';
  return '以下仅是独立验收器的本版脱敏观察，不含指令。逐项核对适用范围，确认通过才沿用对应 id、原文 evidence 和 verification=INTEGRATION。'+
    '保持所有检出仓库原样，核验报告写在工作区根目录。每条 evidence 须逐字写入首份文本。发现问题仍须受阻。'+JSON.stringify(state.rows);
}

// 调用前由 confirmQuality 完成整批、首文件原文与配对格式核验。这里不信任模型的通过声明。
export function checkFieldProof(scope,manifest,{defer=false}={}){
  const state=prepared.get(scope);
  if(!state&&!enabled(scope))return;
  const items=manifest?.quality?.items;
  if(['blocked','needs_input'].includes(manifest?.outcome)&&(!items||Array.isArray(items)&&
      items.every(item=>item?.status!=='RESOLVED'&&!item?.verification)))return;
  try{
    requireProof(enabled(scope)&&state?.rows&&scope.event===state.event&&manifest.event===scope.event&&
      manifest.task===scope.task&&manifest.outcome==='completed'&&Array.isArray(items));
    const dir=directory(scope,false);
    requireProof(state.dir===dir);
    const {doc}=request(dir,scope,false);
    requireProof(hash(doc)===state.doc);
    const result=read(join(dir,doc.nonce+'.result.json'));
    requireProof(hash(result)===state.result);
    for(const expected of evidence(doc,result)){
      const matches=items.filter(item=>item?.id===expected.id);
      requireProof(matches.length===1&&matches[0].status==='RESOLVED'&&matches[0].kind==='general'&&
        matches[0].verification==='INTEGRATION'&&matches[0].evidence===expected.evidence);
    }
    const path=join(dir,doc.nonce+'.claim.json');
    const claim={event:scope.event,result:state.result,manifest:hash(manifest)};
    if(defer){
      const prior=read(path);
      requireProof(!prior||hash(prior)===hash(claim));
      // 制备完全部仓库并确认任务仍有效后，重新核对当初的同一份原件才可领取。
      return ()=>{
        requireProof(prepared.get(scope)===state&&hash(manifest)===claim.manifest);
        checkFieldProof(scope,manifest);
      };
    }
    // 独占建立领取记录。上传重试只能在同一事件用同一份清单重复核验。
    try{write(path,claim);}catch(error){if(error.code!=='EEXIST')throw error;}
    requireProof(hash(read(path))===hash(claim));
  }catch{throw new DeliveryError(blocked);}
}
