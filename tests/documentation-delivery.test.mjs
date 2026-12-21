import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {deliver,isolate,prepareGithub,restoreDelivery} from '../steer-engine-management/development-work.mjs';
import {deliverRun} from '../steer-engine-management/worker-mqtt-bridge.mjs';
import {implementationIssue,manifestIssues} from '../steer-engine-management/development-preflight.mjs';
import {unpack} from '../steer-engine-management/development-bundle.mjs';

const repositories=[{kind:'code',path:'team/app',branch:'main'},{kind:'docs',path:'team/handbook',branch:'main'}];
const config={key:24,type:'rd.role.front',stepType:'rd.develop'};
const input={githubDelivery:true,codeDelivery:1,documentationDelivery:1,repositories,config,
  branchPolicy:{skill:'@role/steer-branch-management',version:'1'},step:16,attempt:1,previous:[],ledger:[],
  handoff:{version:'1'},quality:{version:1,kind:'general',targets:[],due:[]}};
const docs='docs/team/handbook/',main=docs+'用户指南.md',script=docs+'tools/check.py';
const original='# 邮件收取\n服务中断后，按最近一次已保存的位置补收邮件并排除重复记录。';
const changed=original+'\n主动暂停时不派发新任务，恢复后重新检查积压的消息。';
const evidence=implementation=>JSON.stringify({implementation,detail:'已验证章节、相对链接及历史版本入口'});

test('只有平台指定的文档开发单可交付正文与配套工具，普通开发保持代码门槛',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-docs-contract-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for(const overrides of [{githubDelivery:false},{config:{type:'rd.review',key:32}},{codeDelivery:undefined},
    {repositories:[repositories[0]]},{authorizedAction:true},{documentationDelivery:'1'}]){
    assert.throws(()=>isolate(root,{development:{...input,task:randomUUID(),...overrides}}),/文档开发/);
  }
  const repos=repositories.map(r=>({...r,prefix:r.kind+'/'+r.path}));
  const check=(names,documentation=true,implementation='implemented')=>implementationIssue(
    {files:names.map(name=>({name})),outcome:'completed',documentationDelivery:1,evidence:evidence(implementation)},
    repos,false,documentation);
  assert.match(check([main],false),/代码/);
  assert.equal(check(['code/team/app/App.ts'],false),undefined);
  assert.match(check([main],true,'notApplicable'),/正文/);
  assert.match(check([main,'code/team/app/App.ts']),/一个文档仓库/);
  assert.match(check(['核对.md']),/文档仓库/);
  for(const name of ['README.md','检查报告.md','index.md','版本说明.md','review.md','tools/check.py','清单.txt'])
    assert.match(check([docs+name]),/正文/);
  assert.match(check(['a.txt','b.txt','c.txt','d.txt',main]),/前 4/);
  assert.equal(check([main,script]),undefined);
  const issues=(name,docsMode)=>manifestIssues([{name}],'result',repos,true,docsMode);
  assert.equal(issues(script,false).length,1);
  assert.equal(issues(docs+'scripts/check.mjs',true).length,0);
  assert.equal(issues(docs+'build.py',true).length,1);
  assert.equal(issues('code/team/app/App.ts',true).length,1);
});

test('隔离 Git 验证真实正文差异、压缩回执、分仓推送和文档草稿 PR',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-docs-git-')));
  const path=process.env.PATH,real=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  t.after(()=>{process.env.PATH=path;rmSync(root,{recursive:true,force:true});});
  const git=(...args)=>execFileSync(real,['-C',root,'-c','user.name=Test','-c','user.email=test@example.org',...args],
    {encoding:'utf8',stdio:'pipe'}).trim();
  git('init','-b','main','seed');
  writeFileSync(join(root,'seed','用户指南.md'),original);
  git('-C','seed','add','.');
  git('-C','seed','commit','-m','before');
  const before=git('-C','seed','rev-parse','HEAD');
  for(const r of repositories)git('clone','--bare','seed',r.path+'.git');
  // 测试进程只能访问本地裸仓。PR 使用模拟的 gh 接口读回真实分支提交。
  writeFileSync(join(root,'git'),'#!/bin/sh\nexport GIT_ALLOW_PROTOCOL=file\nexec "'+real+
    '" -c "url.file://'+root+'/.insteadOf=https://github.com/" "$@"\n',{mode:0o700});
  const pulls=join(root,'pulls');
  writeFileSync(join(root,'gh'),[
    '#!/bin/sh','case "$4" in','user) echo test ;;','repos/team/handbook/pulls)',
    '  if [ "$6" = POST ]; then echo "$@" >> "'+pulls+'"; exit 1;', // 模拟草稿已创建但写请求回包丢失。
    '  elif [ -f "'+pulls+'" ]; then cat "'+root+'/heads"; fi ;;',
    '*) exit 1 ;;','esac',''].join('\n'),{mode:0o700});
  process.env.PATH=root+':'+path;
  const task=randomUUID(),ref='refs/heads/steer/'+task+'/docs';
  let counter=100;
  const open=async overrides=>{
    const job={rule:{},context:{events:[{id:'steer-'+(++counter)}]},development:{...input,task,...overrides}};
    const scope=await prepareGithub({...isolate(root,job),home:root},job);
    if(job.development.documentationDelivery)assert.match(job.rule.prompt,/文档开发/);
    if(job.development.config.key===46)assert.match(job.rule.prompt,/提审前核验通过，交给 Steer 提交草稿/);
    return scope;
  };
  let bundle;
  const send=async (scope,changes,{status=0,outcome='completed',implementation='implemented',rpc}={})=>{
    const files=Object.entries(changes).map(([name,content])=>{
      mkdirSync(dirname(join(scope.cwd,name)),{recursive:true});
      writeFileSync(join(scope.cwd,name),content);
      return {name,sha256:createHash('sha256').update(content).digest('hex')};
    });
    writeFileSync(join(scope.cwd,scope.name),JSON.stringify({event:scope.event,task,files,outcome,
      handoff:[],quality:{version:1,items:[]},evidence:evidence(implementation),documentRepository:0,codeRepository:1}));
    const run=spawnSync(process.execPath,['.steer-check.mjs'],{cwd:scope.cwd,encoding:'utf8'});
    assert.equal(run.status,status,run.stderr);
    const done=rpc?await deliverRun(rpc,42,scope,{summary:'核对文档'},new AbortController().signal,new AbortController().signal):
      await deliver(scope,'核对文档',async transfer=>{bundle=transfer;});
    assert.equal(done.hash,createHash('sha256').update(done.output).digest('hex'));
    const actual=JSON.parse(done.output);
    assert.equal(done.summary,actual.summary);
    return actual;
  };
  await assert.rejects(send(await open(),{[main]:changed},{implementation:'notApplicable',status:1}),/正文/);
  await assert.rejects(send(await open(),{[main]:'# 本轮目录\n[正文](v1/guide.md)\n<!-- 此处只有摘要没有实际业务正文 -->'},{status:1}),/正文/);
  await assert.rejects(send(await open(),{[main]:original,[script]:'print("ok")'}),/正文/);
  await assert.rejects(send(await open(),{[main]:'# 新标题\n'+original}),/正文/);
  await assert.rejects(send(await open(),{[main]:changed,'code/team/app/App.ts':'export {}'},{status:1}),/代码仓库/);
  const blocked=await send(await open(),{'记录.txt':'缺少业务原稿'},{outcome:'blocked',implementation:'blocked'});
  assert.equal(blocked.documentRepository,undefined);
  assert.equal(git('-C','team/handbook.git','rev-parse',ref),before);
  // 仅交付重试也必须按原来的归档、工具清单和实际正文差异验证。
  const source=await open();
  source.checkActive=()=>{throw Error('暂停本次推送');};
  await assert.rejects(send(source,{'核对.txt':'已验证'.repeat(3000),[main]:changed,[script]:'print("ok")',
    [docs+'README.md']:'[读者入口](用户指南.md)',[docs+'v1/变更记录.md']:'补充暂停规则'}),/暂停本次推送/);
  assert.equal(git('-C','team/handbook.git','rev-parse',ref),before);
  const retry=await open({attempt:2,quality:undefined,deliveryOnly:source.event,
    handoff:{version:'1',resumeFrom:source.event},
    branchPolicy:{skill:'@role/steer-delivery-recovery',version:'1',heads:repositories.map(()=>[before,before])}});
  const summary=restoreDelivery(retry);
  const proof=JSON.parse((await deliver(retry,summary,async transfer=>{bundle=transfer;})).output);
  assert.equal(proof.recoveredFrom,source.event);
  assert.equal(proof.documentRepository,1);
  assert.equal(proof.codeRepository,undefined);
  assert.equal(proof.files.length,4);
  assert.equal(proof.files[1].name,main);
  assert.equal(unpack(bundle)[1].content,changed);
  assert.deepEqual(proof.github[0],[before,before]);
  const head=git('-C','team/handbook.git','rev-parse',ref);
  assert.notEqual(head,before);
  assert.deepEqual(proof.github[1],[before,head]);
  assert.equal(git('-C','team/handbook.git','show',ref+':用户指南.md'),changed);
  assert.equal(git('-C','team/handbook.git','rev-parse','main'),before);
  const row=[1,'open','true',head,before,ref.slice('refs/heads/'.length),'main','team/handbook','team/handbook'].join('\t');
  writeFileSync(join(root,'heads'),row+'\n');
  const prepare=()=>open({step:23,codeDelivery:undefined,documentationDelivery:undefined,
    quality:undefined,authorizedAction:true,authorization:'仅提审',config:{type:'rd.review',key:46},
    branchPolicy:{skill:'@role/steer-branch-integration',version:'1',heads:proof.github}});
  const material={'验收.txt':'核对文档分支并提交草稿'};
  const held=await send(await prepare(),material,{outcome:'blocked'});
  assert.equal(held.outcome,'blocked');
  assert.equal(held.drafts,undefined);
  assert.throws(()=>readFileSync(pulls),{code:'ENOENT'});
  const cancelled=await prepare();
  let checks=0;
  // 走真实桥的交付入口，不在测试中额外设置 checkActive。无改动仓不消耗额外轮询。
  const rpc={request:async packet=>{
    assert.match(packet.path,/capacity=0&running=42&wait=0/);
    return {status:200,payload:{cancel:++checks===2?['42']:[]}};
  }};
  await assert.rejects(send(cancelled,material,{rpc}),/已暂停交付/);
  assert.equal(checks,2);
  assert.throws(()=>readFileSync(pulls),{code:'ENOENT'});
  for(let n=0;n<2;n++){
    const packet=await send(await prepare(),material);
    assert.deepEqual(packet.drafts,[[1,1]]);
    assert.ok(packet.summary.endsWith('https://github.com/team/handbook/pull/1'));
    assert.equal(packet.evidence,evidence('implemented'));
  }
  for(const invalid of [row.replace('true','false'),row.replace('open','closed'),
    row.replace(head,before),row.replace('main','other'),row+'\n'+row]){
    writeFileSync(join(root,'heads'),invalid+'\n');
    await assert.rejects(send(await prepare(),material),/唯一的同版开放草稿/);
  }
  const requests=readFileSync(pulls,'utf8').trim().split('\n');
  assert.equal(requests.length,1);
  assert.match(requests[0],/repos\/team\/handbook\/pulls.*draft=true/);
});

test('工作区仅允许原型岗位附上规定命名的截图，普通根目录图片仍禁止',async()=>{
  const {captureStep}=await import('../steer-engine-management/development-preflight.mjs');
  const input={config:{key:3,stepType:'rd.design'},githubDelivery:true,handoff:{version:1}};
  const issues=(name,i)=>manifestIssues([{name}],'result',[],true,false,captureStep(i));
  const image='steer-before-0123456789abcdef-1280x800.png';
  assert.deepEqual(issues(image,input),[]);
  for(const name of ['other.png','foo/'+image,image.replace('1280','1281'),image.replace('before','custom')])
    assert.equal(issues(name,input).length,1);
  for(const change of [{config:{key:8,type:'rd.develop'}},{analysis:true},{authorizedAction:true},{handoff:null},{githubDelivery:false}])
    assert.equal(issues(image,{...input,...change}).length,1);
});
