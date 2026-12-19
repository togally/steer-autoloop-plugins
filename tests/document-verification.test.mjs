import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {isolate,prepareGithub} from '../steer-engine-management/development-work.mjs';
import {qualityRules,qualityIssue} from '../steer-engine-management/development-preflight.mjs';
import {confirmQuality,qualityGuide} from '../steer-engine-management/rd-quality.mjs';

const due={id:randomUUID(),kind:'general',live:true,title:'版本回查',action:'实际运行工具比对版本'};
const quality={version:1,kind:'general',documentScope:true,targets:[],due:[due]};
const repositories=[{kind:'code',path:'team/app',branch:'main'},{kind:'docs',path:'team/doc.v1',branch:'main'}];
const policy={skill:'@role/steer-branch-management',version:'1'};
const input={step:19,task:randomUUID(),attempt:1,previous:[],ledger:[],handoff:{version:'1'},githubDelivery:true,
  authorizedAction:false,config:{type:'rd.role.qa',stepType:'rd.verify',key:10},branchPolicy:policy,repositories,quality};

test('文档验收只接受指定岗位和文档仓库，原编号、真实联调及首文件证据不可缺',()=>{
  for(const key of [10,11,12,14,22,23])assert.ok(qualityRules({...input,config:{type:'rd.verify',key}}));
  for(const overrides of [{config:{type:'rd.develop',key:10}},{config:{type:'rd.verify',key:46}},
    {repositories:[repositories[0]]},{review:{mode:'revise'}},{authorizedAction:true},{codeDelivery:1},
    {quality:{...quality,documentScope:'true'}},{documentationDelivery:1},{repair:{}},{branchPolicy:undefined}])
    assert.throws(()=>qualityRules({...input,...overrides}),/派单/);
  const rules=qualityRules(input);
  const guide=qualityGuide(input);
  assert.match(guide,/真实检出的文档版本上实际运行/);
  assert.match(guide,/verification=INTEGRATION/);
  const item={id:due.id,kind:'general',status:'RESOLVED',title:due.title,evidence:'已在检出的文档仓执行工具，原文两版一致'};
  const manifest={outcome:'completed',quality:{version:1,items:[]}};
  assert.ok(qualityIssue(manifest,rules));
  manifest.quality.items.push(item);
  assert.match(qualityIssue(manifest,rules),/INTEGRATION/);
  item.verification='INTEGRATION';
  const packet={outcome:'completed',files:[{name:'联调.md',content:'无实测'}]};
  assert.throws(()=>confirmQuality(input,manifest,packet));
  packet.files[0].content=item.evidence;
  confirmQuality(input,manifest,packet);
  assert.deepEqual(packet.quality,manifest.quality);
});

test('隔离 Git 检出只核对受信文档仓的固定引用。未知祖先、缺失和改写的原件不会当作通过',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-doc-proof-')));
  const path=process.env.PATH,real=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  t.after(()=>{process.env.PATH=path;rmSync(root,{recursive:true,force:true});});
  const git=(...args)=>execFileSync(real,['-C',root,'-c','user.name=Test','-c','user.email=test@example.org',...args],
    {encoding:'utf8',stdio:'pipe'}).trim();
  const save=(name,body)=>writeFileSync(join(root,'seed',name),body);
  const commit=()=>{
    git('-C','seed','add','.');
    git('-C','seed','commit','-m','fixture');
    return git('-C','seed','rev-parse','HEAD');
  };
  git('init','-b','main','seed');
  save('内部 原件.txt','unchanged\n');
  save('changed.txt','before\n');
  const original=commit(),unknown='9'.repeat(40);
  save('changed.txt','after\n');
  const url='https://github.com/team/doc.v1/blob/';
  save('正文.md',['内部 原件.txt','内部 原件.txt','changed.txt','absent'].map((p,i)=>
    '[原稿]('+url+original+'/'+encodeURIComponent(p)+'#L'+(i+1)+')').concat([
      url+original+'/%zz',url+unknown+'/secret',url.replace('doc.v1','docXv1')+original+'/other',
      'https://external.invalid/secret']).join('\n'));
  const head=commit();
  const ref='refs/heads/steer/'+input.task+'/docs';
  for(const {kind,path} of repositories){
    git('clone','--bare','seed',path+'.git');
    git('-C',path+'.git','update-ref','refs/heads/steer/'+input.task+'/'+kind,head);
    git('-C',path+'.git','update-ref','refs/heads/main',original);
  }
  // Git 与 gh 均隔离到此临时目录。对网络、凭据以及写分支命令没有需求。
  const log=join(root,'git.log');
  writeFileSync(join(root,'git'),'#!/bin/sh\nexport GIT_ALLOW_PROTOCOL=file\necho "$@" >>"'+log+
    '"\nexec "'+real+'" -c "url.file://'+root+'/.insteadOf=https://github.com/" "$@"\n',{mode:0o700});
  writeFileSync(join(root,'gh'),'#!/bin/sh\n[ "$4" = user ] && echo test\n',{mode:0o700});
  process.env.PATH=root+':'+path;
  const open=async (extra={},branchPolicy=policy)=>{
    const job={rule:{prompt:''},context:{events:[{id:'steer-500'}]},development:{...input,
      branchPolicy:{...branchPolicy,heads:repositories.map(()=>[original,head])},...extra}};
    const scope=await prepareGithub({...isolate(root,job),home:root},job);
    assert.equal(existsSync(join(scope.cwd,'docs/team/doc.v1/.git')),false);
    return job.rule.prompt;
  };
  const prompt=await open();
  assert.ok(prompt.includes('远端任务截止提交 '+head));
  assert.ok(prompt.includes('上轮回执起点 '+original+'（已核实为截止提交的祖先）'));
  assert.ok(prompt.includes('本仓固定引用 '+original+'（已核实为截止提交的祖先）'));
  assert.match(prompt,/去重 3 个路径，原版普通文件 2 个，其中检出树同路径内容相同 1 个/);
  assert.match(prompt,/另有 1 个引用版本未核实/);
  assert.match(prompt,/另有 1 处引用无法解析/);
  assert.doesNotMatch(prompt,/文档检出核对 code|https:|内部 原件|secret/);
  assert.ok(!prompt.split('\n').find(line=>line.startsWith('文档检出核对')).includes(root));
  assert.ok(!prompt.includes(unknown));
  assert.doesNotMatch(readFileSync(log,'utf8'),/push |--depth=128 .*app[.]git|external[.]invalid|9999999999/);
  const old=await open({quality:{...quality,documentScope:undefined}});
  assert.doesNotMatch(old,/文档检出核对|真实检出的文档版本上实际运行/);
  const incomplete=await open({branchPolicy:policy});
  assert.match(incomplete,/前版或本轮远端回执不完整，祖先关系未知/);
  git('-C','seed','switch','-C','upstream',original);
  save('more.md','new upstream file');
  const base=commit();
  git('-C','seed','push',join(root,'team/doc.v1.git'),'HEAD:main');
  const merged=await open({config:{type:'rd.verify',key:12}},{...policy,skill:'@role/steer-branch-integration'});
  assert.ok(merged.includes('检出时远端基准 '+base));
  assert.match(merged,/基准（祖先关系未知）。本次检出的是合并预览树/);
  assert.equal(git('-C','team/doc.v1.git','rev-parse',ref),head);
});
