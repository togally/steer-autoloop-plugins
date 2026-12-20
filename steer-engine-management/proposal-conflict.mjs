// 只在提审分支构造候选，绝不更新原任务提交或 develop。
import {git,remote} from './development-github.mjs';
import {indentMerge} from './rd-indent-merge.mjs';

const sha=/^[0-9a-f]{40}$/;
const taskRef=/^refs\/heads\/steer\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/code$/;
function eligible(r){
  return r.kind==='code'&&taskRef.test(r.ref)&&sha.test(r.before)&&sha.test(r.base)&&
    r.baseRef==='refs/heads/develop'&&r.method==='gh'&&r.url==='https://github.com/'+r.path+'.git';
}

// 返工后缩进冲突可能已消失。此时仅可使用两条真实引用原样合并的树。
async function candidate(repo,first){
  if(!first){
    const [tree,...entries]=(await git(repo,'merge-tree','--write-tree','--no-messages','-z',
      repo.before,repo.base)).split('\0');
    if(sha.test(tree)&&entries.length===1&&entries[0]==='')return tree;
  }
  return indentMerge(repo,git);
}

// PR 标题、分支名称和合并标志都不是证明。独立重算每轮的树，验证任务、基准、上一轮三条父链。
export async function verifyProposalHead(repo,head){
  if(!eligible(repo)||!sha.test(head))return false;
  try{
    let current=head,source=repo.before,target=repo.base;
    const seen=new Set();
    while(!seen.has(current)){
      seen.add(current);
      const fields=(await git(repo,'show','-s','--format=%P %T',current)).split(' ');
      if(![3,4].includes(fields.length)||!fields.every(s=>sha.test(s)))return false;
      const tree=fields.pop(),[before,base,prior]=fields;
      if((current===head?before!==source:await git(repo,'merge-base','--all',before,source)!==before)||
          await git(repo,'merge-base','--all',base,target)!==base||
          tree!==await candidate({...repo,before,base},!prior))return false;
      if(!prior)return true;
      current=prior;source=before;target=base;
    }
  }catch{return false;}
  return false;
}

async function publish(repo,prior,checkActive){
  const ref=repo.ref+'-review';
  let tree;
  // 无法证明为纯缩进时保留真实冲突，允许首次送审原始版本。分支漂移或候选推送失败不走此分支。
  try{tree=await candidate(repo,!prior);}catch{return prior?null:{unresolved:true};}
  // 固定作者时间，同一组输入在响应丢失后仍生成同一候选。
  const commitDate=await git(repo,'show','-s','--format=%cI',repo.before);
  const head=await git({...repo,commitDate},'commit-tree',tree,'-p',repo.before,'-p',repo.base,
    ...(prior?['-p',prior]:[]),'-m','Steer 核对 Java 缩进并准备 develop 验证候选');
  if(!sha.test(head)||await remote(repo)!==repo.before||await remote({...repo,ref:repo.baseRef})!==repo.base)return null;
  await checkActive();
  // 仅可新建或从已复验的父提交快进。推送响应丢失时只读回同一候选。
  try{await git(repo,'push','--no-follow-tags','--force-with-lease='+ref+':'+prior,repo.url,head+':'+ref);}
  catch{ /* 以远端读回为准 */ }
  return await remote({...repo,ref})===head?{ref,head}:null;
}

export async function prepareProposalConflict(repo,{command,checkActive}){
  if(!eligible(repo)||command?.payload?.op!=='PROPOSE'||typeof checkActive!=='function')return null;
  const ref=repo.ref+'-review';
  const prior=await remote({...repo,ref});
  if(prior){
    await git(repo,'fetch','--no-tags','--no-recurse-submodules',repo.url,ref);
    return await verifyProposalHead(repo,prior)?{ref,head:prior}:null;
  }
  return publish(repo,'',checkActive);
}

// 原 PR 开放且返工沿用同一业务分支时，追加新候选，不能强行改写审核历史。
export async function updateProposalConflict(repo,command,prior,checkActive){
  if(!eligible(repo)||!sha.test(prior)||command?.payload?.op!=='PROPOSE'||typeof checkActive!=='function')return null;
  const before=await git(repo,'rev-parse',prior+'^1');
  if(before===repo.before||await git(repo,'merge-base','--all',before,repo.before)!==before||
     !await verifyProposalHead({...repo,before},prior))return null;
  return publish(repo,prior,checkActive);
}
