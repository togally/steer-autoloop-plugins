// 仅管理员可在任务目录绑定已登记的开发仓，模型只能修改 work 下的副本。
import {existsSync,lstatSync,readdirSync,realpathSync,writeFileSync} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {trustedPath} from '../private-path.mjs';
import {bytes,hash,load,manifest,time,uuid} from './files.mjs';
import {planProject,validateBasis} from './planning.mjs';
import {validatePlan} from './project.mjs';
import {checkoutBase,commitCandidate} from './existing-git.mjs';
import {remoteFor,validDevelopmentBranch} from './existing-remote.mjs';
import {stageCandidate} from './existing-pr.mjs';

const check=(ok,why='已有仓库绑定无效，请在本机核对原单')=>{if(!ok)throw Error(why);};
const digest=value=>hash(JSON.stringify(value));
const privateFile=path=>{
  check(trustedPath(path,lstatSync(path)),'请检查本机验证文件权限');
  return load(path);
};
const rules=['只能修改已检出仓库内的可交付源文件。不得改动隐藏文件、生成物、依赖缓存或其他仓库。',
  '已有项目各仓独立验证。候选以锁定提交为父版本，工具仅可推送到本单独有分支。实测由外部验证机执行，独立审查后由操作人送审。禁止合并或发布。'];
function binding(t,method,specs){
  check(uuid(t.id)&&t.scope==='formal'&&uuid(t.assignment?.projectId)&&Array.isArray(t.assignment.repositories)&&
    ['manager','gh','ssh'].includes(method)&&Array.isArray(specs)&&specs.length>0&&specs.length<=8);
  const names=new Set();
  const repositories=specs.map(spec=>{
    check(typeof spec==='string'&&spec.length<=1024);
    const m=/^([a-zA-Z0-9_./-]{1,240})@([a-f0-9]{40}):(ios|web):([a-zA-Z0-9_./-]+)$/.exec(spec);
    check(m&&!/^0+$/.test(m[2]),'请指定已有开发仓、完整提交、检查器和目录');
    const [,repository,base,tool,dir]=m;
    // 本机短名不能含点、目录分隔符或 Windows 保留设备名，原始标识始终用于访问远端。
    const name=repository.split('/').at(-1);
    const path=/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(name)?name:'repo-'+hash(repository).slice(0,16);
    const rows=t.assignment.repositories.filter(r=>r.kind==='code'&&r.path===repository);
    check(rows.length===1&&!names.has(path.toLowerCase()),'仓库须在原单项目中唯一登记');
    names.add(path.toLowerCase());
    const {branch,cloneUrl}=rows[0],targets=[{tool,dir}];
    remoteFor(repository,cloneUrl,method);
    check(validDevelopmentBranch(branch),'不允许绑定发布分支或无效开发分支');
    validatePlan({repositories:[{path,branch,targets}],delivery:tool==='web'?'web':'native',
      checklist:['按原单验收'],instructions:rules[0]},{existing:true});
    return {repository,path,branch,base,targets,...(cloneUrl?{cloneUrl}:{})};
  });
  return {taskId:t.id,projectId:t.assignment.projectId,method,specs,repositories};
}

function identify(file){
  const t=load(file),root=dirname(file);
  check(basename(file)==='task.json'&&basename(root)===t.id&&basename(dirname(root))==='tasks'&&
    realpathSync.native(root)===root&&trustedPath(root,lstatSync(root)));
  return {t,root};
}
const writeOnce=(path,data)=>writeFileSync(path,JSON.stringify(data),{flag:'wx',mode:0o600,flush:true});
export function bindExisting(file,method,specs){
  const {t,root}=identify(file);
  check(['failed','paused'].includes(t.status)&&!t.project&&!t.proposal&&!t.files?.length&&
    !existsSync(join(root,'repositories'))&&!readdirSync(join(root,'work')).length,
    '仅可绑定未接入且没有既有成果的原单');
  const cfg=binding(t,method,specs);
  writeOnce(join(root,'existing.json'),cfg);
  return cfg;
}
function scope(home,t,cwd){
  check(uuid(t.id)&&cwd===join(home,'tasks',t.id,'work')&&realpathSync.native(cwd)===cwd);
  const root=dirname(cwd),file=join(root,'existing.json');
  if(!existsSync(file)){
    check((t.project??t.proposal)?.delivery!=='existing','原仓绑定已丢失，请先核对');
    return;
  }
  const cfg=privateFile(file);
  check(digest(cfg)===digest(binding(t,cfg.method,cfg.specs)));
  const revision=digest([cfg,t.catalog.revision,rules]);
  const existing=cfg.repositories.map(({path,branch,targets})=>({path,branch,targets}));
  const instructions='以下为本单全部已有仓库和固定基准。严格按短名、分支和目标填写，不能增加或省略。'+JSON.stringify(cfg.repositories);
  const validate=plan=>{
    const rows=plan.repositories;
    check(rows.length===existing.length&&existing.every(x=>rows.some(r=>r.path===x.path&&r.branch===x.branch&&
      digest(r.targets)===digest(x.targets))),'请逐仓使用本单绑定的短名、分支和验证目标 '+JSON.stringify(existing));
    for(const row of rows)validatePlan({repositories:[row],delivery:row.targets[0].tool==='web'?'web':'native',
      instructions,checklist:plan.checklist},{existing:true});
    if(plan.parts)check(digest(plan.parts)===digest(rows.map(r=>r.path)));
    return {...plan,delivery:'existing'};
  };
  const plan=t.project??t.proposal;
  if(plan){
    check(plan.delivery==='existing'&&plan.revision===revision&&plan.basis&&plan.planDigest,'原仓计划与绑定不一致');
    validate(plan);
    validateBasis(t,plan);
  }
  const git=r=>({...r,method:remoteFor(r.repository,r.cloneUrl,cfg.method).method,taskId:t.id,
    destination:join(cwd,r.path),gitDir:join(root,'repositories',r.path+'.git')});
  return {root,rows:cfg.repositories.map(git),env:{production:true,revision,rules,cfg:{existing,instructions},
    validatePlan:validate,inheritBaseline:()=>[]}};
}

function verifyReceipt(candidate,proof){
  const {taskId,input,version,digest:sum,repositories}=candidate;
  const bad='外部实测回执与原单、轮次或候选不一致';
  check(proof?.taskId===taskId&&proof.input===input&&proof.version===version&&proof.digest===sum&&
    proof.status==='pass'&&Array.isArray(proof.results)&&proof.results.length===repositories.length,bad);
  return repositories.map(({repository,cloneUrl,base,head})=>{
    const result=proof.results.find(r=>r.repository===repository);
    check(result&&result.cloneUrl===cloneUrl&&result.base===base&&result.head===head&&Array.isArray(result.checks)&&
      result.checks.length>0&&result.checks.length<=32&&result.checks.every(c=>typeof c.name==='string'&&
        /^[\p{L}\p{N} ._-]{1,80}$/u.test(c.name)&&c.name.trim()&&typeof c.digest==='string'&&/^[0-9a-f]{64}$/.test(c.digest)),bad);
    return repository+' '+head+' 已通过 '+result.checks.map(c=>c.name).join('、');
  }).join('\n');
}

export function existingHooks(home,fallback,tools={checkoutBase,commitCandidate,stageCandidate}){
  async function prepareProject(options){
    const {task:t,cwd,signal,save}=options;
    const ctx=scope(home,t,cwd);
    if(!ctx)return fallback.prepareProject(options);
    if(t.project)return t.project;
    if(t.planningDraft&&!t.previousPlanning){
      t.previousPlanning={draft:t.planningDraft,thread:t.threads.lead,at:time()};
    }
    if(t.proposal&&t.proposal.basis.inputs!==t.messages.filter(m=>m.role==='user').length)delete t.proposal;
    const plan=t.proposal??await planProject(options,ctx.env);
    scope(home,t,cwd);
    for(const row of ctx.rows){
      signal.throwIfAborted();
      t.phase='核对并检出 '+row.path;save?.();
      const result=await tools.checkoutBase({...row,signal});
      check(result.base===row.base);
    }
    const verified=ctx.rows.map(r=>r.path);
    const receipt={local:true,remote:true,verified,bases:ctx.rows.map(
      ({repository,branch,base,cloneUrl})=>({repository,branch,base,...(cloneUrl?{cloneUrl}:{})}))};
    t.messages.push({role:'lead',at:time(),text:'已核对并检出 '+ctx.rows.map(r=>r.path+' '+r.base.slice(0,12)).join('、')+'。仅操作本单工作区。'});
    return {...plan,receipt,repositories:plan.repositories.map(r=>({...r,head:ctx.rows.find(x=>x.path===r.path).base}))};
  }

  async function verifyProject(options){
    const {task:t,cwd,files,signal}=options;
    const ctx=scope(home,t,cwd);
    if(!ctx)return fallback.verifyProject(options);
    const {root,rows}=ctx;
    const {inputSeq:input,version,id:taskId}=t,sum=digest(files);
    const unchanged=()=>{
      signal.throwIfAborted();
      check(t.inputSeq===input&&t.version===version&&digest(manifest(cwd))===sum,'候选或用户输入已变化，请重新核对');
    };
    check(t.project?.delivery==='existing');
    unchanged();
    for(const f of files){
      if(!rows.some(r=>f.name.startsWith(r.path+'/')))return {status:'fix',summary:'请移除授权仓库以外的文件'};
      const data=bytes(join(cwd,f.name),8*1024*1024);
      if(/\.(ipa|jar|mobileprovision|p12|jks|p8|keystore|key|cer|pem)$/i.test(f.name)||
        /-----BEGIN [^\n]*PRIVATE KEY|Bearer [a-zA-Z0-9._-]{20}|(?:gh[pousr]_|sk-)[a-zA-Z0-9_-]{22}/.test(data.toString()))
        return {status:'fix',summary:'交付中包含凭据或安装包，请改用外部注入'};
    }
    const repositories=[],commits=[];
    for(const row of rows){
      const prefix=row.path+'/';
      const items=files.filter(f=>f.name.startsWith(prefix)).map(f=>({...f,name:f.name.slice(prefix.length)}));
      if(!items.length)return {status:'fix',summary:row.path+' 缺失交付文件'};
      const {head,changed}=await tools.commitCandidate({...row,files:items,signal});
      if(!changed)return {status:'fix',summary:row.path+' 尚未交付变更，请核对原单'};
      const {repository,cloneUrl,branch,base,path}=row;
      repositories.push({repository,branch,base,head,...(cloneUrl?{cloneUrl}:{})});
      commits.push({path,sha:head});
    }
    const candidate={taskId,input,version,digest:sum,repositories};
    const file=join(root,'proof-'+sum+'.json');
    const summary=existsSync(file)?verifyReceipt(candidate,privateFile(file)):null;
    for(const [i,row] of rows.entries()){
      unchanged();
      const {head}=repositories[i];
      const staged=await tools.stageCandidate({...row,head,signal});
      check(staged.head===head,'任务分支的提交不符');
    }
    unchanged();
    if(!t.candidate||digest(t.candidate)!==digest(candidate)){
      t.candidate=candidate;
      t.messages.push({role:'lead',at:time(),text:'候选已推送到独立任务分支，等待外部实测。\n'+repositories.map(r=>r.repository+' '+r.head).join('\n')});
    }
    if(!summary)return {status:'skip',commits,summary:'任务分支已核对，等待外部实测回执，导入后请在原单继续'};
    return {status:'pass',summary,commits,planDigest:t.project.planDigest};
  }
  verifyProject.supportsHandoff=fallback.verifyProject?.supportsHandoff;
  verifyProject.retryPlan=t=>t.project?.delivery==='existing'?undefined:fallback.verifyProject?.retryPlan?.(t);
  return {prepareProject,verifyProject};
}

if(process.argv[1]&&resolve(process.argv[1])===import.meta.filename){
  try{
    const [action,file,...args]=process.argv.slice(2);
    const path=resolve(file);
    if(action==='bind')console.log(JSON.stringify(bindExisting(path,args[0],args.slice(1)).repositories));
    else{
      const {t,root}=identify(path);
      if(action==='status')console.log(JSON.stringify({status:t.status,phase:t.phase,error:t.error,candidate:t.candidate}));
      else{
        check(action==='proof'&&args.length===1&&t.status==='failed'&&t.candidate?.input===t.inputSeq&&
          t.candidate.version===t.version&&t.candidate.digest===digest(manifest(join(root,'work'))));
        const proof=JSON.parse(bytes(resolve(args[0]),65536).toString().replace(/^\uFEFF/,''));
        const summary=verifyReceipt(t.candidate,proof);
        writeOnce(join(root,'proof-'+proof.digest+'.json'),proof);
        console.log(summary);
      }
    }
  }catch(e){console.error(e.message);process.exitCode=1;}
}
