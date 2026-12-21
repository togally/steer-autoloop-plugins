// 只读平台已绑定的 PR。评论作为不受信任的资料交接，不从正文解析链接、命令或凭据。
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {githubEnvironment} from './github-account.mjs';
import {DeliveryError,git,validate} from './development-github.mjs';
import {verifyProposalHead} from './proposal-conflict.mjs';
import {verifyMergedFollowup} from './merged-followup.mjs';

const run=promisify(execFile);
const hash=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);
const check=ok=>{if(!ok)throw Error();};
const author='author { login } body url createdAt lastEditedAt isMinimized';
const nodes={
  comments:author,
  reviews:author+' state submittedAt commit { oid }',
  reviewThreads:`id isResolved isOutdated path line originalLine diffSide
    comments(first:100) { pageInfo { hasNextPage } nodes {
      ${author} state replyTo { url } commit { oid } originalCommit { oid }
      pullRequestReview { state isMinimized }
    }}`
};

// 每次翻页均重读来源与版本。只有绑定的仓库名、编号和分页游标可作为 GraphQL 变量。
async function page(repo,item,keys,cursor,signal){
  const [owner,name]=repo.path.split('/');
  const query=`query($owner:String!,$name:String!,$number:Int!,$cursor:String){
    viewer { login }
    repository(owner:$owner,name:$name){nameWithOwner pullRequest(number:$number){
      number state isDraft url baseRefName headRefName headRefOid headRef { target { oid } } mergeCommit { oid } headRepository {nameWithOwner}
      ${keys.map(k=>k+'(first:40,after:$cursor){pageInfo{hasNextPage endCursor} nodes{'+nodes[k]+'}}').join('\n')}
    }}}`;
  const args=['api','--hostname','github.com','graphql','-f','query='+query,'-f','owner='+owner,
    '-f','name='+name,'-F','number='+item.number];
  if(cursor)args.push('-f','cursor='+cursor);
  const {stdout}=await run('gh',args,{env:githubEnvironment(),cwd:process.env.HOME,timeout:15000,maxBuffer:524288,signal});
  const {data,errors}=JSON.parse(stdout);
  const pr=data?.repository?.pullRequest,fullName=repo.path.toLowerCase();
  check(!errors?.length&&(!repo.login||data.viewer?.login===repo.login)&&
    data.repository.nameWithOwner.toLowerCase()===fullName&&pr.headRepository.nameWithOwner.toLowerCase()===fullName&&
    pr.number===item.number&&pr.url.toLowerCase()==='https://github.com/'+fullName+'/pull/'+item.number&&
    pr.baseRefName==='develop'&&pr.state===(item.state==='MERGED'?'MERGED':'OPEN')&&hash(pr.headRefOid));
  return pr;
}

// 候选 PR 可能沿用原任务分支的历史提交。复演其合并树，不把同名分支当作来源证明。
async function source(repo,item,pr){
  const name='steer/'+item.branchTask+'/'+repo.kind,ref='refs/heads/'+name;
  if(item.state!=='MERGED')check(ref===repo.ref&&hash(repo.before)&&repo.before===repo.remote);
  if(item.mergedHead!==undefined||item.mergeCommit!==undefined){
    const review=pr.headRefName===name+'-review';
    check(item.state==='MERGED'&&!pr.isDraft&&hash(item.mergedHead)&&hash(item.mergeCommit)&&
      pr.headRefOid===item.mergedHead&&pr.mergeCommit?.oid===item.mergeCommit&&
      (pr.headRef===null||pr.headRef?.target?.oid===item.mergedHead)&&(pr.headRefName===name||review));
    const tmp=await mkdtemp(join(tmpdir(),'steer-merged-pr-'));
    try{
      const r={...repo,ref,meta:tmp,dir:tmp,before:item.head,baseRef:'refs/heads/develop'};
      await git(r,'init','--quiet','--template=');
      await git(r,'fetch','--no-tags','--no-recurse-submodules',repo.url,
        'refs/pull/'+item.number+'/head:refs/steer-check/source',r.baseRef+':refs/steer-check/base');
      check(await git(r,'rev-parse','refs/steer-check/source')===item.mergedHead);
      r.base=await git(r,'rev-parse','refs/steer-check/base');
      check(await verifyMergedFollowup(r,{mergedHead:item.mergedHead,mergeCommit:item.mergeCommit,review}));
    }finally{await rm(tmp,{recursive:true,force:true});}
    return;
  }
  const heads=[item.head];
  if(item.state!=='MERGED')heads.push(repo.before);
  if(pr.headRefName===name){
    if(heads.includes(pr.headRefOid))return;
    // PR 快照可能落后于刚推送的任务分支。只允许读取同一条第一父链上的旧评审，
    // 不替换评审版本，也不把历史评审当作最新提交的提审回执。
    check(item.state!=='MERGED'&&pr.headRef?.target?.oid===repo.before);
    const tmp=await mkdtemp(join(tmpdir(),'steer-pr-history-'));
    try{
      const r={...repo,meta:tmp,dir:tmp};
      await git(r,'init','--quiet','--template=');
      await git(r,'fetch','--no-tags','--no-recurse-submodules','--depth=64','--filter=blob:none',repo.url,ref);
      check(await git(r,'rev-parse','FETCH_HEAD')===repo.before);
      const path=(await git(r,'rev-list','--first-parent','--max-count=64',repo.before)).split('\n');
      const at=path.indexOf(pr.headRefOid);
      check(at>0&&path.indexOf(item.head)>at);
    }finally{await rm(tmp,{recursive:true,force:true});}
    return;
  }
  check(repo.kind==='code'&&pr.headRefName===name+'-review');
  const tmp=await mkdtemp(join(tmpdir(),'steer-pr-'));
  try{
    const r={...repo,ref,meta:tmp,dir:tmp,baseRef:'refs/heads/develop'};
    await git(r,'init','--quiet','--template=');
    await git(r,'fetch','--no-tags','--no-recurse-submodules',repo.url,
      'refs/pull/'+item.number+'/head:refs/steer-check/source',r.baseRef+':refs/steer-check/base');
    check(await git(r,'rev-parse','refs/steer-check/source')===pr.headRefOid);
    r.before=await git(r,'rev-parse',pr.headRefOid+'^1');
    r.base=await git(r,'rev-parse','refs/steer-check/base');
    check(heads.includes(r.before)&&await verifyProposalHead(r,pr.headRefOid));
  }finally{await rm(tmp,{recursive:true,force:true});}
}

function clean(value){
  return value.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi,'[已隐藏]')
    .replace(/\b(?:gh[pousr]_\w{16,}|github_pat_\w{16,}|sk-[\w-]{12,}|AKIA[0-9A-Z]{16}|Bearer\s+\S+)|https?:\/\/[^\s/]+@/gi,'[已隐藏]')
    .replace(/((?:password|secret|token|authorization|api[_-]?key|密码|密钥)["']?\s*[:=]\s*)[^\s,]{6,}/gi,'$1[已隐藏]')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/g,'');
}

function collect(pr,key,connection,out){
  const link=url=>typeof url==='string'&&url.toLowerCase().startsWith(pr.url.toLowerCase()+'#')&&
    /^#[a-z0-9_-]+$/i.test(url.slice(pr.url.length));
  const rows=connection.nodes;
  check(Array.isArray(rows)&&rows.length<=40);
  for(const row of rows){
    const thread=key==='reviewThreads'?row:null;
    if(thread)check(thread.comments.pageInfo.hasNextPage===false&&thread.comments.nodes.length<=100&&
      typeof thread.path==='string'&&typeof thread.isResolved==='boolean'&&typeof thread.isOutdated==='boolean');
    for(const c of thread?thread.comments.nodes:[row]){
      const review=thread?c.pullRequestReview:key==='reviews'?c:null;
      if(c.isMinimized||c.state==='PENDING'||review?.isMinimized||
         review&&['PENDING','DISMISSED'].includes(review.state)||!c.body.trim())continue;
      const at=(key==='reviews'&&c.submittedAt)||c.createdAt;
      check(typeof at==='string'&&Number.isFinite(Date.parse(at))&&(!c.author||typeof c.author.login==='string')&&
        link(c.url)&&(!c.replyTo||link(c.replyTo.url)));
      const commit=c.originalCommit?.oid??c.commit?.oid;
      check(!commit||hash(commit));
      out.push({kind:thread?'inline':review?'review':'comment',author:c.author?.login||'已注销',
        createdAt:at,url:c.url,body:clean(c.body),...(c.lastEditedAt&&{editedAt:c.lastEditedAt}),
        ...(commit&&{commit}),...(review&&{reviewState:review.state}),
        ...(thread&&{threadId:thread.id,resolved:thread.isResolved,outdated:thread.isOutdated,
          path:clean(thread.path),line:thread.line??thread.originalLine,originalLine:thread.originalLine,
          side:thread.diffSide,...(c.replyTo&&{replyTo:c.replyTo.url})})});
    }
  }
  check(out.length<=200&&Buffer.byteLength(JSON.stringify(out))<=256*1024);
}

export async function readPrFeedback(repo,item,signal){
  try{
    validate([repo]);
    check(repo.method==='gh'&&repo.branch==='develop'&&repo.url==='https://github.com/'+repo.path+'.git'&&
      Number.isSafeInteger(item.number)&&item.number>0&&item.base==='develop'&&hash(item.head)&&
      ['OPEN','DRAFT','CONFLICT','MERGED'].includes(item.state)&&
      typeof item.branchTask==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(item.branchTask));
    const keys=Object.keys(nodes);
    const pr=await page(repo,item,keys,null,signal);
    await source(repo,item,pr);
    const comments=[];
    for(const key of keys){
      let data=pr[key];
      for(let n=1;;n++){
        collect(pr,key,data,comments);
        const {hasNextPage,endCursor}=data.pageInfo;
        if(hasNextPage===false)break;
        check(n<3&&hasNextPage===true&&typeof endCursor==='string'&&endCursor.length>0&&endCursor.length<=1024);
        const next=await page(repo,item,[key],endCursor,signal);
        check(next.headRefOid===pr.headRefOid&&next.headRefName===pr.headRefName&&
          next.headRef?.target?.oid===pr.headRef?.target?.oid&&next.mergeCommit?.oid===pr.mergeCommit?.oid);
        data=next[key];
      }
    }
    return {repository:repo.path,number:item.number,head:item.head,reviewHead:pr.headRefOid,url:pr.url,
      state:pr.state,draft:pr.isDraft,comments};
  }catch{
    signal?.throwIfAborted();
    throw new DeliveryError('原合并申请的版本、评审和讨论未能完整核对。请检查 GitHub 读取权限、分支版本和讨论规模。');
  }
}
