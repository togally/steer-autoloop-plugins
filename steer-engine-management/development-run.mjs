// 只以当前节点登记的研发来源、唯一事件及其冻结的规则版本核对执行。
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {lstatSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {developmentSource} from './builtin-source.mjs';

const pathFor=(home,id)=>{
  if(!/^[1-9][0-9]{0,18}$/.test(id))throw Error('任务事件编号不正确');
  return join(home,'steer-node','development',id+'.json');
};

export function freezeInput(home,id,p){
  const path=pathFor(home,id);
  const input=p.development;
  if(!input?.task||!input.config||!p.subject.endsWith('/'+input.task+'/'+input.step)||
      input.config.type!==p.type||typeof input.target!=='string'||!input.target.includes(' / ')||
      !Number.isSafeInteger(input.attempt)||input.attempt<1)throw Error('研发输入不匹配');
  const value=JSON.stringify({subject:p.subject,type:p.type,input});
  if(Buffer.byteLength(value)>60000)throw Error('交接资料超过单次限制');
  mkdirSync(join(home,'steer-node','development'),{recursive:true,mode:0o700});
  try{writeFileSync(path,value,{mode:0o600,flag:'wx'})}
  catch(e){
    if(e.code!=='EEXIST'||readFileSync(path,'utf8')!==value)throw Error('本轮输入已冻结');
  }
}

// 平台只允许在已加载的 Agent 和 Worker 上执行。原生事件自身不能提供派工权限。
export function attachInput(home,worker,job){
  const events=job?.context?.events||[];
  const e=events.find(x=>x.source===developmentSource&&x.detail==='steer-rd/1');
  if(!e)return;
  if(events.length!==1||!e.id.startsWith('steer-'))throw Error('混合事件不能派发研发任务');
  const {subject,type,input}=JSON.parse(readFileSync(pathFor(home,e.id.slice(6)),'utf8'));
  if(subject!==e.subject||type!==e.type||input.target!==job.agent.id+' / '+worker)throw Error('实际目标与本轮指定目标不符');
  job.development=input;
  job.session=null;
  job.context.open=[];
  job.context.decided=[];
  job.context.waiting=[];
}

// 接单后准备工作区期间中断，原生租约只会变为 unknown。没有启动回执也不能断言原进程已停。
// 仅允许常规开发回到人工核对，保留原生记录，不重跑已授权的外部操作或自动修复。
function missingLaunch(run,p){
  const i=p.development,c=i.config;
  return run.attempts===0&&run.session===null&&run.link===null&&run.last_result===null&&
    c?.type===p.type&&(c.stepType||c.type)==='rd.develop'&&[8,9,24].includes(c.key)&&
    i.handoff&&i.githubDelivery===true&&i.codeDelivery===1&&i.authorizedAction===false&&
    i.branchPolicy?.skill==='@role/steer-branch-management'&&!i.authorization&&!i.deliveryOnly&&
    !i.analysis&&!i.kickoff&&!i.alignment&&!i.migration&&!i.repair&&!i.readOnly;
}

export function readProgress(home,id,p){
  const db=new DatabaseSync(join(home,'hub.db'),{readOnly:true});
  try{
    const projection=(collection,key)=>{
      const row=db.prepare('SELECT data FROM projections WHERE collection=? AND key=?').get(collection,String(key));
      return row&&JSON.parse(row.data);
    };
    const event=projection('events',p.nativeEvent);
    if(!event||event.source!==developmentSource||event.key!=='steer-'+id||
       event.type!==p.type||event.subject!==p.subject||event.detail!=='steer-rd/1')return;
    const rows=db.prepare('SELECT run_id FROM run_events WHERE event_id=?').all(event.id);
    if(rows.length!==1||db.prepare('SELECT count(*) AS n FROM run_events WHERE run_id=?').get(rows[0].run_id).n!==1)return;
    const run=projection('runs',rows[0].run_id);
    if(!run)return;
    const rules=projection('config',run.rules_version)?.value;
    const rule=rules?.rules.find(r=>r.name===run.rule);
    const worker=rules?.agents?.[run.agent]?.worker;
    if(rule?.to!==run.agent||!worker||p.development.target!==run.agent+' / '+worker)return;
    if(!run.claimed_at&&!run.finished_at&&!p.stop)return;
    const result={nativeEvent:p.nativeEvent,runId:String(run.id),worker,agent:run.agent,status:'RUNNING'};
    // 租约失联不代表进程停止。仅交回核对，不自动创建下一轮或覆盖已有成果。
    if(run.state==='unknown' && !run.finished_at && !p.stop && !run.cancel_at &&
        ([32,51].includes(p.development.config?.key)||missingLaunch(run,p))){
      try{
        lstatSync(join(home,'steer-node','development','proof-'+run.id+'.json'));
      }catch(error){
        if(error.code==='ENOENT'){
          return {...result,status:'FAILED',output:'Worker 已失联，重试前请核对原进程已停止、远端任务分支与上轮交付一致。'};
        }
      }
    }
    if(run.finished_at){
      result.status=run.state==='cancelled'?'STOPPED':run.last_result&&run.state==='done'?'DONE':'FAILED';
      result.output=String(run.summary||run.error||'').slice(0,500);
      if(!p.stop&&result.status==='STOPPED'&&p.development.handoff&&/^(?:模型额度耗尽|交付待核对)，/.test(result.output)){
        result.status='FAILED';
      }
      if(result.status==='DONE'){
        try{
          const proof=JSON.parse(readFileSync(join(home,'steer-node','development','proof-'+run.id+'.json'),'utf8'));
          if(proof.summary===result.output&&proof.worker===worker&&proof.event===id){
            result.verifiedSha256=proof.hash;
            result.output=proof.output;
          }
        }catch{/* 没有可复核的产物时回到人工确认。 */}
      }
    }
    return result;
  }finally{db.close()}
}
