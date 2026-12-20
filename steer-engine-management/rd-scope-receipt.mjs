// 原生“没有工作”也可能是岗位核验。只认平台冻结的订单和实物，不采信文字结论。
import {join} from 'node:path';
import {realpathSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {DeliveryError,planPush} from './development-github.mjs';

const event=v=>typeof v==='string'&&/^[1-9]\d{0,18}$/.test(v);
const rejected=()=>{throw new DeliveryError('岗位复核缺少原始依据、分支已变化或存在待办，未推送');};

function eligible(scope){
  const {input:i,repos}=scope,c=i.config,q=i.quality,p=i.branchPolicy,pr=i.pullRequestReviews;
  return !scope.inquiry&&i.scopeCheckVersion===1&&c?.key===9&&c.ask===false&&(c.stepType||c.type)==='rd.develop'&&
    i.mode==='auto'&&i.authorizedAction===false&&i.feedback===''&&i.codeDelivery===1&&i.githubDelivery===true&&
    i.handoff?.version&&!i.handoff.resumeFrom&&i.workDraft&&!i.workDraft.resumeFrom&&
    !['retryStep','frontendRecheck','returnToReview','repair','review','codeReview','deliveryOnly','kickoff','readOnly',
      'analysis','autoRepair','codeReviewEvent','migration','rerunOf','documentationDelivery','autoReconcile'].some(k=>i[k]!=null)&&
    q?.development===true&&q.kind==='general'&&Array.isArray(q.due)&&q.due.length===(i.clientScopeReview?1:0)&&
    pr?.version===1&&event(pr.event)&&Array.isArray(pr.items)&&pr.items.length>0&&
    p?.skill==='@role/steer-branch-management'&&Array.isArray(p.heads)&&repos?.length>0&&
    p.heads.length===repos.length&&repos.every(({before,remote,tree},n)=>{
      const pair=p.heads[n];
      return !tree&&before===remote&&/^[0-9a-f]{40}$/.test(before)&&Array.isArray(pair)&&
        pair.length===2&&pair[0]===before&&pair[1]===before;
    });
}

export function scopeNothing(scope,payload){
  return payload?.outcome==='nothing'&&typeof payload.summary==='string'&&!!payload.summary.trim()&&
    Object.keys(payload).every(k=>['outcome','summary','usage','session'].includes(k))&&eligible(scope);
}

export function requireScopeResult(scope,data){
  if(!eligible(scope)||data.outcome!=='completed'||data.checks?.passed===false||
      JSON.parse(data.evidence).implementation!=='notApplicable'||data.handoff?.resolution?.open?.length||
      !data.files?.length||!data.files.every(f=>typeof f?.name==='string'&&/^[^/]+[.](txt|md)$/.test(f.name))||
      !Array.isArray(data.quality?.items)||data.quality.items.length!==(scope.input.clientScopeReview?1:0))rejected();
}

// 旧执行器漏签时，先在原节点核对原件及仓库。只用于判断能否重新执行，不复制或签收旧结果。
export async function checkScopeSource(scope,file){
  const {input:i,doc,task}=scope,id=i.scopeReceiptEvent;
  if(id===undefined)return;
  if(!eligible(scope)||i.clientScopeReview||!event(id)||!event(scope.event)||!event(i.branchPolicy.sourceEvent)||
      BigInt(id)>=BigInt(scope.event)||BigInt(id)<=BigInt(i.branchPolicy.sourceEvent)||
      !Number.isSafeInteger(i.attempt)||i.attempt<2)rejected();
  const work=JSON.parse(file(join(doc,'work-'+id+'.json'),65536));
  if(work.event!==id||work.task!==task||work.step!==i.step||!/^round-[a-zA-Z0-9]{6}\/workspace$/.test(work.workspace)||
      (work.branchTask??task)!==(i.branchPolicy.branchTask??task)||work.repos?.length!==scope.repos.length||
      scope.repos.some((r,n)=>r.prefix!==work.repos[n].prefix||r.before!==work.repos[n].base))rejected();
  const prior=join(doc,'..','..',work.workspace);
  if(realpathSync(prior)!==prior||prior===scope.cwd)rejected();
  const last=JSON.parse(file(join(prior,'steer-result-'+i.step+'-'+(i.attempt-1)+'.json'),65536));
  if(last.task!==task||last.event!==id||!Array.isArray(last.files)||last.files.length>160)rejected();
  requireScopeResult(scope,last);
  let limit=12*1024*1024;
  for(const item of last.files){
    const bytes=file(join(prior,item.name),limit,true);
    if(createHash('sha256').update(bytes).digest('hex')!==item.sha256)rejected();
    limit-=bytes.length;
  }
  await planPush({...scope,sourceWorkspace:prior,repos:scope.repos.map(r=>({...r}))},[],{verifiedOnly:true});
}
