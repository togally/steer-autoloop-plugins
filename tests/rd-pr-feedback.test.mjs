import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {readPrFeedback} from '../steer-engine-management/rd-pr-feedback.mjs';
import {DeliveryError} from '../steer-engine-management/development-github.mjs';

const page=(...nodes)=>({nodes,pageInfo:{hasNextPage:false}});
const older='f'.repeat(40);
const url='https://github.com/team/project/pull/25';
const comment=(body,patch={})=>({author:{login:'owner'},createdAt:'2026-12-01T10:20:30Z',
  url:url+'#issuecomment-5',body,isMinimized:false,...patch});

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'pr-feedback-')),path=process.env.PATH;
  t.after(()=>{process.env.PATH=path;rmSync(dir,{recursive:true,force:true});});
  writeFileSync(join(dir,'gh'),`#!/usr/bin/env node
const fs=require('node:fs'),args=process.argv.slice(2),root=${JSON.stringify(dir)};
const query=args.find(a=>a.startsWith('query='));
if(args.slice(0,4).join(' ')!=='api --hostname github.com graphql'||!query.startsWith('query=query(')||
    query.includes('mutation')||!args.includes('owner=team')||!args.includes('name=project')||
    !args.includes('number=25')||process.env.GH_TOKEN||process.env.GITHUB_TOKEN)process.exit(2);
fs.appendFileSync(root+'/calls','1');
const name=args.includes('cursor=next')?'next':'first';
process.stdout.write(fs.readFileSync(root+'/'+name));
`,{mode:0o700});
  process.env.PATH=dir+':'+path;
  const branchTask=randomUUID(),head='a'.repeat(40),name='steer/'+branchTask+'/code',pathName='team/project';
  const repo={path:pathName,kind:'code',method:'gh',login:'worker',url:'https://github.com/'+pathName+'.git',
    branch:'develop',ref:'refs/heads/'+name,remote:head,before:head};
  const item={branchTask,number:25,base:'develop',head,state:'OPEN'};
  const write=(patch={},target='first',extra={})=>writeFileSync(join(dir,target),JSON.stringify({
    data:{viewer:{login:'worker'},repository:{nameWithOwner:pathName,pullRequest:{number:25,state:'OPEN',isDraft:true,
      url,headRefName:name,headRefOid:head,headRepository:{nameWithOwner:pathName},baseRefName:'develop',
      comments:page(),reviews:page(),reviewThreads:page(),...patch}}},...extra}));
  return {repo,item,write,called:()=>existsSync(join(dir,'calls')),read:()=>readPrFeedback(repo,item)};
}

test('能读取转草稿的原 PR 的正式评审正文，保留行内历史与回复且不传递撤回、未发布或隐藏内容',async t=>{
  const {write,read,item}=fixture(t);
  const note=comment('修改校验',{state:'COMMENTED',url:url+'#pullrequestreview-2',commit:{oid:item.head}});
  const line=comment('缺少校验',{state:'SUBMITTED',url:url+'#discussion_r6',originalCommit:{oid:older},
    pullRequestReview:{state:'CHANGES_REQUESTED'}});
  write({comments:page(comment('查一下'),comment('隐藏',{isMinimized:true})),
    reviews:page(note,{...note,state:'DISMISSED'},{...note,state:'PENDING'},{...note,body:'  '}),
    reviewThreads:page({id:'t',path:'App.java',line:null,originalLine:12,diffSide:'RIGHT',isOutdated:true,
      isResolved:true,comments:page(line,{...line,pullRequestReview:{state:'DISMISSED'}},
        {...line,url:url+'#discussion_r7',replyTo:{url:line.url},body:'已修复'})})});
  const result=await read();
  assert.equal(result.draft,true);
  assert.deepEqual(result.comments.map(v=>v.body),['查一下','修改校验','缺少校验','已修复']);
  const [,review,thread,reply]=result.comments;
  assert.equal(review.kind,'review');
  assert.equal(review.commit,item.head);
  assert.equal(review.author,'owner');
  assert.equal(review.reviewState,'COMMENTED');
  assert.equal(thread.commit,older);
  assert.ok(thread.resolved&&thread.outdated&&thread.line===12&&thread.path==='App.java');
  assert.equal(reply.replyTo,line.url);
});

test('按游标读取截断页，二次请求重新核验同一仓库、分支和提交',async t=>{
  const {write,read,repo,item}=fixture(t);
  const reviews={nodes:[],pageInfo:{hasNextPage:true,endCursor:'next'}};
  repo.before=repo.remote='b'.repeat(40);
  write({reviews,headRefOid:repo.before});
  write({reviews:page(comment('跟进',{state:'CHANGES_REQUESTED',commit:{oid:item.head}})),headRefOid:repo.before},'next');
  const answer=await read();
  assert.equal(answer.head,item.head);
  assert.equal(answer.reviewHead,repo.before);
  assert.equal(answer.comments[0].body,'跟进');
  write({headRefOid:item.head},'next');
  await assert.rejects(read,DeliveryError);
  write({reviews,headRefOid:repo.before},'next');
  await assert.rejects(read,DeliveryError);
});

test('拒绝错仓、同名外仓、错分支、错版本和不完整的响应，不输出原始错误',async t=>{
  const {write,read,repo,called}=fixture(t);
  const source=repo.url;
  repo.url='https://other.invalid/team/project';
  await assert.rejects(read,DeliveryError);
  assert.equal(called(),false);
  repo.url=source;
  for(const bad of [{baseRefName:'main'},{headRepository:{nameWithOwner:'other/project'}},
    {headRefName:'steer/'+randomUUID()+'/code'},{number:26},{state:'CLOSED'},{headRefOid:older},
    {comments:page(comment('X'.repeat(270000)))}]){
    write(bad);
    await assert.rejects(read,DeliveryError);
  }
  write({},'first',{errors:[{message:'token-not-for-agent'}]});
  await assert.rejects(read,e=>e instanceof DeliveryError&&!e.message.includes('token-not-for-agent'));
});

test('已合入后仍按原始提交核对，普通评论没有伪造的版本号，敏感文字隐藏',async t=>{
  const {repo,item,write,read}=fixture(t);
  repo.ref='refs/heads/steer/'+randomUUID()+'/code';
  repo.before=repo.remote=older;
  item.state='MERGED';
  write({state:'MERGED',isDraft:false,comments:page(comment('检查权限 token=not-for-agent'))});
  const {comments:[entry]}=await read();
  assert.equal(entry.commit,undefined);
  assert.equal(entry.body,'检查权限 token=[已隐藏]');
  write({state:'MERGED',headRefOid:older});
  await assert.rejects(read,DeliveryError);
});

test('评审页落后时以原提交到检出版本的第一父历史核对旧评审，分叉或引用变化不接收',async t=>{
  const {write,repo,item,read}=fixture(t);
  const dir=process.env.PATH.split(':')[0], current='d'.repeat(40), snapshot='b'.repeat(40);
  repo.before=repo.remote=current;
  writeFileSync(join(dir,'git'),`#!/usr/bin/env node
const fs=require('node:fs'),args=process.argv.slice(2);
const current=JSON.parse(fs.readFileSync(${JSON.stringify(join(dir,'history'))}));
if(args.includes('fetch')){
 if(args.at(-1)!==${JSON.stringify(repo.ref)}||args.at(-2)!==${JSON.stringify(repo.url)}||
   !args.includes('--depth=64')||!args.includes('--no-recurse-submodules'))process.exit(2);
}else if(args.includes('rev-parse'))console.log(current[0]);
else if(args.includes('rev-list')&&args.includes('--first-parent'))console.log(current.join('\\n'));
else if(!args.includes('init'))process.exit(2);
`,{mode:0o700});
  const history=rows=>writeFileSync(join(dir,'history'),JSON.stringify(rows));
  const lag={headRefOid:snapshot,headRef:{target:{oid:current}},comments:page(comment('原评审'))};
  write(lag);
  history([current,snapshot,item.head]);
  const result=await read();
  assert.equal(result.reviewHead,snapshot);
  assert.equal(result.head,item.head);
  assert.equal(result.comments[0].body,'原评审');
  for(const bad of [[current,item.head],[current,snapshot],[current,item.head,snapshot],[older,snapshot,item.head]]){
    history(bad);
    await assert.rejects(read,DeliveryError);
  }
  history([current,snapshot,item.head]);
  write({...lag,headRef:{target:{oid:older}}});
  await assert.rejects(read,DeliveryError);
  write({...lag,reviews:{nodes:[],pageInfo:{hasNextPage:true,endCursor:'next'}}});
  write({...lag,headRef:{target:{oid:older}}},'next');
  await assert.rejects(read,DeliveryError);
});

test('追加提交的合并申请须对应原冻结头、合入提交和实际第一父链',async t=>{
  const {write,repo,item,read}=fixture(t);
  const dir=process.env.PATH.split(':')[0],mergedHead='b'.repeat(40),mergeCommit='c'.repeat(40),base='d'.repeat(40);
  Object.assign(item,{state:'MERGED',mergedHead,mergeCommit});
  const old=item.head;
  const pr={state:'MERGED',isDraft:false,headRefOid:mergedHead,headRef:null,mergeCommit:{oid:mergeCommit}};
  write(pr);
  writeFileSync(join(dir,'git'),`#!/usr/bin/env node
const args=process.argv.slice(2),head='${mergedHead}',merge='${mergeCommit}',base='${base}',old='${old}';
if(args.includes('fetch')){
 if(!args.includes('refs/pull/25/head:refs/steer-check/source')||
    !args.includes('refs/heads/develop:refs/steer-check/base')||
    !args.includes('${repo.url}')||!args.includes('--no-recurse-submodules'))process.exit(2);
}else if(args.includes('rev-parse')){
 console.log(args.at(-1)==='--is-shallow-repository'?'false':args.at(-1)==='refs/steer-check/source'?head:base);
}else if(args.includes('rev-list')&&args.includes('--first-parent')){
 console.log((args.at(-1)===base?[base,merge]:[head,old]).join('\\n'));
}else if(args.includes('show')&&args.at(-1)===merge)console.log(old+' '+head);
else if(!args.includes('init'))process.exit(2);
`,{mode:0o700});
  const result=await read();
  assert.equal(result.head,old);
  assert.equal(result.reviewHead,mergedHead);
  for(const patch of [{headRefOid:older},{headRef:{target:{oid:older}}},{mergeCommit:null},{mergeCommit:{oid:older}}]){
    write({...pr,...patch});
    await assert.rejects(read,DeliveryError);
  }
  write(pr);
  item.head=older;
  await assert.rejects(read,DeliveryError);
});
