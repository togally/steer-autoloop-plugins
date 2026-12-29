import {hostname} from 'node:os';
import {join} from 'node:path';
import {readdirSync} from 'node:fs';
import {dir,hash,load,manifest,preview,store,time,uuid} from './files.mjs';
import {digest,execute,note,roleView,transient} from './lead.mjs';
import {checkWorkspace,discussLimit,missingSimulator,resumeCommand,ToolUnavailable} from './limitations.mjs';
import {validateRepositories} from './existing-remote.mjs';
import {validateBasis} from './planning.mjs';
import {assertVisualApproval} from './visual.mjs';
import {needsPair,webEvidence} from './integration.mjs';

const clean=s=>String(s??'').replace(/(?:Bearer\s+|sk-|gh[pousr]_)[\w.-]{10,}/gi,'[已隐藏]');
export function reason(e){
  const m=String(e?.message||'');
  return /^[\p{L}\p{N} ，。·、_-]{1,140}$/u.test(m)&&/[\u4e00-\u9fff]/u.test(m)?clean(m):'本轮执行失败，请检查本机环境';
}
const scopes=['trial','rehearsal','formal'];
function taskState(t){
  const state={scope:t.scope||'trial',protocol:t.protocol||1,timing:t.timing};
  if(t.project){
    const {mode,revision,delivery,layout,parts,entry}=t.project;
    state.project={mode,revision,delivery,layout,parts,entry};
    if(t.project.basis)state.project.applied=t.project.basis.skills.map(({name,version,clauseId})=>({name,version,...(clauseId?{clauseId}:{})}));
  }
  const turns=t.planningStats?.turns;
  if(turns?.length)state.planning={turns:turns.length,ms:turns.reduce((n,r)=>n+r.ms,0),patches:turns.filter(r=>r.stage==='patch').length};
  if(t.repairs?.length)state.repairs={count:t.repairs.length,passed:t.repairs.filter(r=>r.status==='passed').length,status:t.repairs.at(-1).status,owner:t.repairs.at(-1).owner};
  for(const key of ['browser','verification']){
    const proof=t[key];
    if(proof&&proof.digest===digest(t.files)&&(proof.input===undefined||proof.input===t.inputSeq))
      state[key]={status:proof.status,summary:clean(proof.summary)};
  }
  // 仅允许试用送审的同版网页。实测、入口、双宽度场景及文件清单任一失配都收起预览。
  if(t.scope==='formal'&&['review','done'].includes(t.status)&&t.project?.delivery==='web'&&
     t.verification?.status==='pass'&&t.verification.input===t.inputSeq&&t.verification.digest===t.reviewDigest&&
     t.reviewDigest===digest(t.files)&&t.files.some(f=>f.preview&&f.name===t.project.entry)&&webEvidence(t))
    state.previewEntry=t.browser.entry;
  if(t.suite&&t.suite.input===t.inputSeq)state.scenarios=t.suite.cases.map(c=>clean(c.name));
  if(t.nativeSuite?.input===t.inputSeq)state.scenarios=t.nativeSuite.cases.map(c=>clean(c.name));
  if(t.evidenceRevision)state.evidence={count:t.evidenceRevision,pending:t.evidenceRevision-(t.evidenceSeen||0)};
  if(t.visualReview?.input===t.inputSeq&&t.visualReview.digest===digest(t.files))
    state.visual={pass:t.visualReview.pass,pages:t.visualReview.pages};
  return state;
}
function view(t,partial){
  const {id,title,status,phase,version,createdAt,updatedAt,error}=t;
  return {id,automated:!!t.messages[0]?.automated,title:clean(title),status,phase,version,createdAt,updatedAt,error,partial:clean(partial),
    projectId:t.assignment?.projectId,issueId:t.assignment?.issueId,projectName:t.assignment?.projectName,
    revision:t.catalog.revision,source:t.catalog.source,
    ...taskState(t),
    messages:t.messages.slice(-32).map(m=>({...m,text:clean(m.text)})),
    agents:t.agents.slice(-20).map(a=>({...a,summary:clean(a.summary)})),
    files:t.files.map(({name,size,preview,digest})=>({name,size,preview,...(t.scope==='formal'?{digest}:{})}))};
}
export class PrimaryWorker {
  tasks=new Map();
  active=new Map();
  constructor({home,invoke,readCatalog,notify,production=false,leadAccess=false,mode='codex',prepareProject,verifyProject}){
    this.home=home;this.root=dir(join(home,'tasks'));
    Object.assign(this,{invoke,readCatalog,notify,production,leadAccess,mode,prepareProject,verifyProject});
  }
  async init(){
    this.catalog=await this.readCatalog();
    for(const id of readdirSync(this.root).filter(uuid)){
      const t=load(join(this.root,id,'task.json'));
      if(t.id!==id)throw Error('任务与工作目录不匹配');
      this.tasks.set(id,t);
      if(t.status==='running'){
        t.status='paused';t.phase='上次运行中断，可继续';
        if(t.timing)delete t.timing.at;
        for(const a of t.agents)if(a.status==='running')a.status='paused';
        this.save(t);
      }
    }
  }
  snapshot(){
    const {source,warning,revision,roles,syncedAt}=this.catalog;
    return {worker:{name:hostname(),platform:process.platform,mode:this.mode,online:true,lastSeen:time()},
      catalog:{source,warning,revision,syncedAt,roles:roles.map(roleView)},
      tasks:[...this.tasks.values()].sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt))
        .map(t=>view(t,this.active.get(t.id)?.partial))};
  }
  cwd(t){return dir(join(this.root,t.id,'work'));}
  resumeOriginal(t){
    checkWorkspace({task:t,home:this.home,cwd:this.cwd(t),leadAccess:this.leadAccess});
    delete t.limitation;
    note(t,'system','本人请求恢复原任务，重新核对执行条件。');
  }
  save(t){
    const now=time();
    const timer=t.timing??={runningMs:0,waitingMs:0,retries:0,resumes:0};
    if(timer.at){
      const delta=Math.max(0,Date.parse(now)-Date.parse(timer.at));
      if(timer.state==='running')timer.runningMs+=delta;
      if(['waiting','review'].includes(timer.state))timer.waitingMs+=delta;
    }
    timer.state=t.status;timer.at=now;
    t.updatedAt=now;
    store(join(this.root,t.id,'task.json'),t);
    this.notify();
  }
  launch(t){
    const run={abort:new AbortController()};
    this.active.set(t.id,run);
    // 每次模型调用有独立预算，前几步的用时不占用返工的时间。整轮仍有限制。
    const timeout=AbortSignal.timeout(60*60*1000);
    const signal=AbortSignal.any([timeout,run.abort.signal]);
    const invoke=async options=>{
      const turn=AbortSignal.timeout((t.scope!=='trial'?(options.readOnly?5:12):20)*60*1000);
      const local=AbortSignal.any([signal,turn]);
      try{
        const result=await this.invoke({...options,signal:local});
        local.throwIfAborted();
        return result;
      }catch(error){
        if(turn.aborted)throw Error('单次执行已超时，请在原任务继续');
        throw error;
      }
    };
    const discuss=()=>discussLimit({task:t,home:this.home,cwd:this.cwd(t),leadAccess:this.leadAccess,
      signal,invoke,save:()=>this.save(t)});
    run.done=Promise.resolve().then(async()=>{
      const cwd=this.cwd(t);
      t.scope??='trial';
      if((t.scope==='formal')!==this.production||!scopes.includes(t.scope))throw Error('待正式接入，独立验证页不接正式任务');
      if(this.production&&t.limitation)return discuss();
      if(t.scope!=='trial'){
        t.phase='核对项目配置与本机能力';this.save(t);
        if(!this.prepareProject||!this.verifyProject)throw Error('待接入演练，缺少项目准备或验收工具');
        const planning=async options=>{
          const allowed=this.production&&this.leadAccess===true&&!options.independent;
          if(options.leadAccess===true?(!allowed||options.readOnly):!options.readOnly)
            throw Error('立项权限与本机配置不符');
          const input=t.inputSeq;
          try{return await invoke(options);}
          catch(e){
            signal.throwIfAborted();
            if(!transient(e)||input!==t.inputSeq)throw e;
            t.timing.retries++;
            t.phase='恢复立项会话';this.save(t);
            return invoke(options.independent?options:{...options,threadId:t.threads.lead});
          }
        };
        const project=await this.prepareProject({task:t,cwd,signal,invoke:planning,leadAccess:this.leadAccess,
          save:()=>this.save(t),stream:v=>{run.partial=v;this.notify();}});
        signal.throwIfAborted();
        if(!project?.revision||!project?.mode||!Array.isArray(project.repositories)||!project.repositories.length)
          throw Error('未收到有效的项目配置和仓库基准');
        t.project=project;
        this.save(t);
      }
      await execute({task:t,home:this.home,cwd,invoke,leadAccess:this.leadAccess,verifyProject:this.verifyProject,save:()=>this.save(t),
        stream:v=>{run.partial=v;this.notify();},signal,control:c=>{run.control=c;}});
    }).catch(async e=>{
      if(!this.production||!(e instanceof ToolUnavailable)||t.limitation||signal.aborted)throw e;
      run.partial='';
      run.control=null;
      t.limitation={stage:e.stage,reason:reason(e)};
      await discuss();
    })
      .catch(e=>{
        if(run.abort.signal.aborted)return;
        t.status='failed';t.phase=t.scope!=='trial'&&!t.project?'待接入':'可在原任务继续';
        t.error=timeout.aborted?'本轮已超时':reason(e);
        if(t.limitation){
          t.phase='主 Agent 未完成评估';
          t.error=t.limitation.reason+'。'+t.error;
        }
        for(const a of t.agents)if(a.status==='running')a.status='failed';
      }).finally(()=>{this.active.delete(t.id);this.save(t);});
    run.done.catch(()=>{this.storageError=true;this.notify();});
  }
  async stop(t,cancel){
    const run=this.active.get(t.id);
    run?.abort.abort();
    await run?.done;
    t.status=cancel?'cancelled':'paused';
    t.phase=cancel?'已取消':'已暂停';
    for(const a of t.agents)if(a.status==='running')a.status=t.status;
  }
  async close(){
    await Promise.all([...this.active.keys()].map(async id=>{
      const t=this.tasks.get(id);await this.stop(t,false);this.save(t);
    }));
  }
  // 收据和任务状态一起落盘，重放不重复执行。由 MQTT 接收队列串行调用。
  async handle({id,action,taskId,text,version,name,expires,automated=false,scope='trial',assignment}){
    if(this.storageError)throw Error('本地存储异常，请检查可用空间');
    const now=Date.now();
    if(!uuid(id)||!Number.isSafeInteger(expires)||expires<now||expires>now+120000)throw Error('指令已过期');
    if(action==='catalog.refresh'){
      this.catalog=await this.readCatalog();
      this.notify();return {ok:true};
    }
    if(['task.start','task.message','task.reject','task.evidence'].includes(action)&&
      (typeof text!=='string'||!text.trim()||text.length>6000))throw Error('请输入一到六千字的任务或意见');
    const start=action==='task.start';
    const target=start?id:taskId;
    let t=this.tasks.get(target);
    if(this.production&&(start?scope:t?.scope)!=='formal')throw Error('找不到正式任务');
    if(!scopes.includes(scope)||!start&&scope!=='trial')throw Error('请核对接单方式');
    // 项目和事项标识参与去重。同一指令重发时沿用首次接单的资料和手册，避免偏好更新覆盖在途任务。
    if(assignment!==undefined){
      if(!this.production||!start||scope!=='formal'||!assignment||typeof assignment!=='object'||
        Array.isArray(assignment)||JSON.stringify(assignment).length>65536||
        (assignment.projectId===undefined?(assignment.issueId!==undefined||assignment.projectName!==undefined):
          (!uuid(assignment.projectId)||typeof assignment.projectName!=='string'||!assignment.projectName.trim()||
           assignment.projectName.length>256||(assignment.issueId!==undefined&&!uuid(assignment.issueId)))))
        throw Error('项目资料无效，请重新选择');
      if(assignment.repositories!==undefined){
        if(!assignment.projectId)throw Error('请先选择所属项目');
        validateRepositories(assignment.repositories);
      }
    }
    const key=hash(JSON.stringify([action,target,text,version,automated,...(scope==='trial'?[]:[scope]),
      ...(assignment?.projectId?[assignment.projectId,assignment.issueId]:[])]));
    const ack={ok:true,taskId:target};
    if(t?.requests[id]){
      if(t.requests[id].key!==key)throw Error('重复指令内容不一致');
      return ack;
    }
    if(start){
      if(t)throw Error('任务编号冲突');
      const matches=this.catalog.roles.filter(r=>r.promptKey==='steer-lead-role');
      if(matches.length>1)throw Error('主岗位绑定不唯一');
      const lead=matches[0]?.name??this.catalog.roles.find(r=>r.name==='项目经理'&&r.promptKey!=='steer-mail-role')?.name;
      if(!lead)throw Error('没有项目经理岗位');
      t={id,lead,scope,...(assignment?{assignment:structuredClone(assignment)}:{}),protocol:2,title:text.trim().split('\n')[0].slice(0,70),createdAt:time(),catalog:this.catalog,
        messages:[],threads:{},agents:[],files:[],pending:[],version:0,requests:{},inputSeq:0,checks:0};
      dir(join(this.root,id));this.cwd(t);this.tasks.set(id,t);
    }
    if(!t)throw Error('找不到本地任务');
    if(automated&&['task.approve','task.cancel','task.pause'].includes(action))throw Error('自动验证不能代替本人确认');
    if(action==='task.status')return ack;
    if(action==='file')return {...ack,content:preview(this.cwd(t),t.files,name)};
    const allow=(...list)=>{if(!list.includes(t.status))throw Error('任务已变化，请按最新状态操作');};
    let launch=false;
    switch(action){
      case 'task.start':case 'task.message':case 'task.reject':case 'task.resume':{
        if(action==='task.message'){
          const retry=t.status==='failed'&&this.production&&!automated;
          if(retry){
            // 兼容升级前因模拟器检查停下的原单，不修改该单的角色快照或立项依据。
            if(!t.limitation&&t.project?.delivery==='native'&&t.error===missingSimulator)
              t.limitation={stage:'原生实测',reason:missingSimulator};
          }else allow('waiting','running');
          if(t.limitation){
            if(automated)throw Error('受限任务须由本人回复');
            if(text.trim()===resumeCommand){
              allow('waiting','failed');
              // 控制指令不增加业务轮次或作废当前用例。
              this.resumeOriginal(t);
              text=undefined;
            }
          }
          if(retry){
            if(text)note(t,'system','上轮停止。'+reason({message:t.error})+'。保留已交付文件和用例，结合补充说明继续。');
            if(t.timing)t.timing.resumes++;
          }
        }
        if(action==='task.reject'){
          allow('review');
          if(version!==t.version)throw Error('评审版本已过期');
        }
        if(action==='task.resume'){
          allow('paused','failed');
          if(t.limitation?.result==='blocked'&&!automated)this.resumeOriginal(t);
          if(automated){
            if(t.scope!=='rehearsal'||t.status!=='failed'||!t.budget?.blocked||t.budget.input!==t.inputSeq||
                t.messages.some(m=>m.role==='user'&&!m.automated)||!t.messages[0]?.automated||t.proxyResumeInput===t.inputSeq)
              throw Error('仅允许在代理演练原单上续办一次已中止的返工');
            const audits=t.repairs?.filter(r=>r.input===t.inputSeq&&r.events[0]?.sources?.some(s=>s.source==='review'))??[];
            if(t.budget.count!==5||audits.length<2||new Set(audits.map(r=>r.events[0].digest)).size!==audits.length||
               audits.at(-1).status!=='blocked'||t.lastFailure?.digest!==digest(manifest(this.cwd(t)))||
               Object.values(t.budget.attempts).some(n=>n!==1))throw Error('没有可核对的连续修复进展');
            t.proxyResumeInput=t.inputSeq;
            t.budget.blocked=false;
            const prior=audits.at(-1);
            t.repairs.push({round:t.repairs.length+1,input:t.inputSeq,stage:'review',status:'escalated',owner:null,
              events:[{status:'escalated',at:time(),digest:t.lastFailure.digest,prior:prior.round,proxy:true}]});
            note(t,'system','代理验证请求主 Agent 接手已中止的返工，保留原意见和全部检查记录。');
            t.pending.push({input:t.inputSeq,result:'已触发返工上限。请汇总历次证据，先核对同类问题的完整范围，再安排一轮集中处理和原场景复测。未经验证不得提交。'});
          }
          // 操作人续办时，受信检查方案已调整可原样复测一次。旧回执缺摘要时也只允许一次。
          const v=t.verification;
          if(!automated&&t.protocol===2&&t.scope!=='trial'&&t.status==='failed'&&t.project&&
             !t.batch&&!t.budget?.blocked&&v?.status==='fix'&&v.input===t.inputSeq&&
             t.lastFailure?.input===t.inputSeq&&t.lastFailure.digest===v.digest&&
             v.digest===digest(manifest(this.cwd(t)))&&t.planRetry?.input!==t.inputSeq){
            const plan=this.verifyProject?.retryPlan?.(t);
            if(plan&&plan!==v.touch?.planDigest){
              t.planRetry={input:t.inputSeq,plan,digest:v.digest,proof:v.proof};
              t.reviewInput=t.inputSeq;
              note(t,'system','操作人请求按当前受信测试方案重新实测，原失败记录和剩余返工次数保留。');
            }
          }
          if(t.timing)t.timing.resumes++;
          if(t.status==='failed'&&t.budget?.blocked)delete t.budget;
        }
        if(text){
          note(t,'user',text.trim(),automated);t.inputSeq++;
          if(action==='task.reject')t.messages.at(-1).rejectedVersion=version;
          if(action==='task.reject')t.pending.push({input:t.inputSeq,result:(automated?'模拟用户':'用户')+'驳回第 '+version+' 版，按最新意见修改后重新送审。'});
        }
        launch=t.status!=='running';
        if(launch){t.status='running';t.phase='主 Agent 已接单';delete t.error;}
        break;
      }
      case 'task.evidence':{
        allow('running','waiting','paused','failed');
        if(version!==t.version)throw Error('任务版本已变化，请核对证据');
        if((t.evidenceRevision||0)-(t.evidenceSeen||0)>=12)throw Error('请等待本批问题处理后再提交');
        const seq=t.evidenceRevision=(t.evidenceRevision||0)+1;
        (t.evidence??=[]).push({seq,at:time(),input:t.inputSeq,version,automated,
          digest:digest(t.files),text:text.trim()});
        note(t,'system','复测反馈 '+seq+' · 已排队，不打断当前工作。'+text.trim().slice(0,500));
        break;
      }
      case 'task.pause':allow('running');await this.stop(t,false);break;
      case 'task.cancel':allow('waiting','running','review','failed','paused');await this.stop(t,true);break;
      case 'task.approve':{
        allow('review');
        if(t.version!==version)throw Error('评审版本已过期');
        if(t.project?.basis||t.project?.planDigest||t.verification?.planDigest){
          validateBasis(t,t.project);
          if(t.verification?.planDigest!==t.project.planDigest)throw Error('本轮立项依据与验证目标不符');
        }
        if(t.project?.delivery==='web'&&!webEvidence(t))throw Error('本轮网页证据不完整或已变化');
        if(needsPair(t.project)&&t.verification?.integration?.status!=='pass')throw Error('本轮缺少多端联调回执');
        if(t.scope!=='trial'&&(t.verification?.status!=='pass'||
          t.verification.input!==t.inputSeq||t.verification.digest!==t.reviewDigest))throw Error('本轮缺少项目实测回执');
        if(digest(t.files)!==t.reviewDigest||digest(manifest(this.cwd(t)))!==t.reviewDigest)throw Error('成果已变化，请驳回后重新审查');
        if(t.evidenceRevision!==t.evidenceSeen)throw Error('还有复测反馈未检查');
        assertVisualApproval(this.home,t);
        t.status='done';t.phase='审核通过';break;
      }
      default:throw Error('未知指令');
    }
    for(const [rid,receipt] of Object.entries(t.requests))if(receipt.expires<now)delete t.requests[rid];
    t.requests[id]={key,expires};
    this.save(t);
    if(launch)this.launch(t);
    else if(action==='task.message'){
      // 先持久化，若正好换轮，下一次主 Agent 决策会带上最新意见。
      this.active.get(t.id)?.control?.steer(text).catch(()=>{});
    }
    return ack;
  }
}

// 保留独立验证页的导入名，正式入口必须显式启用。
export {PrimaryWorker as LabWorker};
