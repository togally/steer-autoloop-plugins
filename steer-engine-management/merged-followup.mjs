import {git} from './development-github.mjs';
import {verifyProposalHead} from './proposal-conflict.mjs';

const sha=value=>typeof value==='string'&&/^[a-f0-9]{40}$/.test(value);
const taskRef=/^refs\/heads\/steer\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/(code|docs)$/;

// 只走第一父链，不能借合入别的分支带来的祖先冒充原交付。超出可核对范围时保留待核对。
async function lineage(r,head){
  return (await git(r,'rev-list','--first-parent','--max-count=4096',head)).split('\n');
}

// 调用方先核对原仓 PR、远端引用并拉取完整对象。这里只证明实际合入的版本，不继承原版验收结论。
export async function verifyMergedFollowup(r,{mergedHead,mergeCommit,review}){
  if(![mergedHead,mergeCommit,r.before,r.base].every(sha)||typeof review!=='boolean'||
      r.method!=='gh'||r.url!=='https://github.com/'+r.path+'.git'||r.baseRef!=='refs/heads/develop'||
      taskRef.exec(r.ref)?.[1]!==r.kind||!['code','docs'].includes(r.kind)||review&&r.kind!=='code')return false;
  try{
    if(await git(r,'rev-parse','--is-shallow-repository')!=='false'||
        !(await lineage(r,r.base)).includes(mergeCommit))return false;
    const parents=(await git(r,'show','-s','--format=%P',mergeCommit)).split(' ');
    if(parents.length!==2||parents[1]!==mergedHead||parents[0]===mergedHead)return false;
    const chain=await lineage(r,mergedHead);
    const index=chain.indexOf(r.before);
    if(!review)return index>0;
    // 专用候选的第一父必须是原任务提交。用合入前的 develop 重演候选，不能只认同名分支。
    return index>1&&await verifyProposalHead({...r,base:parents[0]},chain[index-1]);
  }catch{return false;}
}
