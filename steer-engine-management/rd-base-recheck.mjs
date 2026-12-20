// 只允许原生首领、纯报告的集成测试在没有交付副作用时重领。判断依据来自真实 Git 引用，不能由报告文字触发。
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {git,remote,DeliveryError} from './development-github.mjs';

const oid=/^[0-9a-f]{40}$/;
export class BaseRecheck extends DeliveryError {}

export function canRecheck(scope,data,payload){
  const {input:i,repos}=scope;
  return scope.firstClaim===true&&payload?.outcome==='done'&&data.outcome==='completed'&&
    !['ask','events','notice','later','resolve'].some(key=>payload[key]?.length)&&
    ![payload.summary,data.summary].some(s=>typeof s==='string'&&/^待你处理[：:]/.test(s.trimStart()))&&
    i.mode==='auto'&&i.githubDelivery===true&&i.handoff&&i.authorizedAction===false&&!i.authorization&&
    !i.workDraft&&!i.review&&!i.codeDelivery&&!i.deliveryOnly&&!i.analysis&&!i.repair&&!i.migration&&!i.kickoff&&
    i.branchPolicy?.skill==='@role/steer-branch-integration'&&(i.config.stepType||i.config.type)==='rd.verify'&&
    [12,14,22,23].includes(i.config.key)&&i.quality?.due?.every(x=>!x.live)&&
    data.quality?.items?.every(x=>x.status==='RESOLVED')&&
    data.files.length>0&&data.files.every(f=>!f.binary&&!f.name.includes('/'))&&
    !existsSync(join(scope.doc,scope.event))&&repos?.length>0&&repos.every((r,n)=>
      r.preexisting&&r.branch==='develop'&&r.baseRef==='refs/heads/develop'&&oid.test(r.base)&&
      r.remote===r.before&&r.before===i.branchPolicy.heads?.[n]?.[1]&&oid.test(r.before));
}

// planPush 已核对清单、工作树和未跟踪项。这里只读，保留 publish 在实际写入前的第二次检查。
export async function recheckBase(scope,signal){
  let moved=false;
  for(const r of scope.repos){
    signal?.throwIfAborted();
    const original=r.tree||await git(r,'rev-parse',r.before+'^{tree}');
    if(await git(r,'write-tree')!==original)return;
    let base;
    const head=await remote({...r,after:undefined},value=>{base=value;});
    if(head!==r.before||!oid.test(base))throw new DeliveryError(r.path+' · 测试期间任务分支变化或基准缺失，请核对');
    if(base!==r.base)moved=true;
  }
  if(!moved)return;
  await scope.checkActive?.();
  signal?.throwIfAborted();
  throw new BaseRecheck('集成测试期间基准更新，尚未交付。请在新基准重新检出并测试。');
}
