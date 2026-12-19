// 只有本进程实际生成并核实的合并树才能走缩进冲突复测。输入清单不能声明已核验。
const candidates=new WeakMap();

export function canInspectIndent(scope,repo){
  const i=scope.input,c=i.config;
  return scope.draftWorker&&repo.kind==='code'&&repo.remote===repo.before&&
    i.githubDelivery===true&&i.handoff&&i.mode==='auto'&&i.authorizedAction===false&&!i.authorization&&
    !i.kickoff&&!i.inquiry&&!scope.inquiry&&!i.migration&&!i.analysis&&!i.readOnly&&!i.deliveryOnly&&
    !i.repair&&!i.review&&!i.rerunOf&&i.returnToReview==null&&!i.codeDelivery&&!i.documentationDelivery&&
    i.quality?.version===1&&!i.quality.documentScope&&i.quality.kind==='general'&&
    i.branchPolicy?.skill==='@role/steer-branch-integration'&&
    i.branchPolicy.heads?.[scope.repos.length]?.[1]===repo.before&&
    (c.stepType||c.type)==='rd.verify'&&[12,14,22,23].includes(c.key);
}

export function markIndentCandidate(repo,tree){
  if(!/^[a-f0-9]{40}$/.test(tree))throw Error('合并树无效');
  candidates.set(repo,{tree,head:repo.before,base:repo.base,verified:false});
}

export function requiresIndentTest(repo){return candidates.has(repo);}

export function recordIndentTest(repo,passed){
  const item=candidates.get(repo);
  if(item)item.verified=passed===true;
}

export function canDeliverTree(repo,tree){
  const item=candidates.get(repo);
  return !item||item.verified&&item.tree===tree&&repo.tree===tree&&repo.base===item.base&&repo.before===item.head;
}
