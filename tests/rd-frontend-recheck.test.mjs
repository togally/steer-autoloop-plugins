import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {frontendRecheckAllowed,implementationIssue,qualityIssue,qualityRules,phaseFileIssue} from '../steer-engine-management/development-preflight.mjs';
import {validateChecks} from '../steer-engine-management/rd-checks.mjs';
import {confirmQuality,qualityGuide} from '../steer-engine-management/rd-quality.mjs';
import {checkFrontendRecheck} from '../steer-engine-management/rd-recheck.mjs';
import {deliver,isolate,prepareGithub,prove} from '../steer-engine-management/development-work.mjs';

const sha=body=>createHash('sha256').update(body).digest('hex');
const due=['缺货筛选','分页'].map(title=>({id:randomUUID(),kind:'general',title,action:'验证'+title+'操作'}));
const detail='离线运行两个宽度的库存组件，路径均通过';
const checks=['选中缺货后只显示库存为零的商品','切换第二页后只显示第二页的两条商品'];
const report=[detail,...checks].join('\n')+'\n';
const filename='库存复验.txt';
const manifest=()=>({outcome:'completed',evidence:JSON.stringify({implementation:'rechecked',detail}),
  files:[{name:filename,sha256:sha(report)}],handoff:[],
  quality:{version:1,items:due.map(({id,title,kind},n)=>({id,title,kind,status:'RESOLVED',evidence:checks[n]}))}});
const input=()=>({
  task:randomUUID(),step:4,attempt:3,mode:'auto',config:{type:'rd.role.ui',stepType:'rd.develop',key:24,ask:false},
  handoff:{version:'1'},authorizedAction:false,codeDelivery:1,githubDelivery:true,ledger:[],previous:[],
  repositories:[{kind:'docs',path:'retail/handbook',branch:'release'},{kind:'code',path:'retail/web',branch:'release'}],
  branchPolicy:{skill:'@role/steer-branch-management',version:'1',heads:[['a'.repeat(40),'a'.repeat(40)],['b'.repeat(40),'d'.repeat(40)]]},
  frontendRecheck:{event:'101',repository:1,head:'d'.repeat(40)},
  quality:{version:1,kind:'general',development:true,due:structuredClone(due),targets:[],scheduled:[{step:7,title:'实机复验',live:true}]}
});

test('前端原版复验只认平台订单中的既有实现与本地到期项，模板位置、项目名和重试不影响核对',()=>{
  const i=input();
  assert.equal(frontendRecheckAllowed(i),true);
  assert.equal(frontendRecheckAllowed({...i,retryStep:true,step:18,workDraft:{resumeFrom:'201'}}),true);
  assert.match(qualityGuide(i),/implementation=rechecked/);
  for(const patch of [{frontendRecheck:undefined},{attempt:1},{mode:'manual'},{config:{...i.config,key:9}},
    {config:{...i.config,ask:true}},{config:{...i.config,stepType:'rd.review'}},{codeDelivery:undefined},
    {authorizedAction:true},{readOnly:true},{rerunOf:'100'},{codeReview:1},{repair:{}},{returnToReview:6},
    {documentationDelivery:1},{deliveryOnly:'100'},{migration:{}},{kickoff:true},{review:{}},
    {branchPolicy:{...i.branchPolicy,skill:'@role/steer-branch-integration'}},{branchPolicy:{...i.branchPolicy,heads:[]}},
    {quality:{...i.quality,due:[]}},{quality:{...i.quality,documentScope:true}},
    ...[{repository:0},{repository:2},{event:101},{event:'bad'},{head:'b'.repeat(40)}]
      .map(value=>({frontendRecheck:{...i.frontendRecheck,...value}}))]){
    assert.ok(!frontendRecheckAllowed({...i,...patch}));
  }
  const local=input();
  local.quality.due[0].repairRetest=true;
  assert.equal(qualityRules(local).frontendRecheck,true);
  assert.throws(()=>qualityRules({...local,frontendRecheck:undefined}),/独立复测/);
  for(const target of [{live:true},{implementation:true},{canTransfer:true},{scheduled:true},{scheduledReview:true},
    {scheduledOptions:[2]},{kind:'java'},{kind:'browser'}]){
    const changed=input();
    Object.assign(changed.quality.due[1],target);
    assert.equal(frontendRecheckAllowed(changed),false);
    assert.doesNotMatch(qualityGuide(changed),/implementation=rechecked/);
  }
  assert.match(implementationIssue(manifest(),[],false),/未开放/);
  assert.match(implementationIssue(manifest(),[],false,true,true),/未开放/);
  assert.match(implementationIssue({...manifest(),files:[{name:'code/retail/web/App.ts'}]},[],false,false,true),/根目录/);
  assert.match(implementationIssue({...manifest(),evidence:JSON.stringify({implementation:'implemented',detail})},[],false,false,true),/代码实现/);
});

test('原版复验逐项验证独立观察与原件，遗漏、延期、重复、冒充实测和增加任务均不可结案',()=>{
  const i=input(),rules=qualityRules(i);
  const good=manifest();
  assert.equal(qualityIssue(good,rules),undefined);
  assert.equal(phaseFileIssue(good,rules,filename,report),undefined);
  for(const text of [detail,checks.join('\n'),report+'\0']){
    assert.match(phaseFileIssue(good,rules,filename,text),/原文/);
    assert.throws(()=>confirmQuality(i,good,{files:[{name:filename,content:text}]}),/原文/);
  }
  assert.equal(phaseFileIssue(good,rules,filename,report+'fail 0\n0 failed\nFAILURES: 0'),undefined);
  for(const add of ['列表未通过','查询未执行','分页未验证','测试失败','NOT RUN','fail 1','10 failed']){
    assert.match(phaseFileIssue(good,rules,filename,report+add),/未通过/);
  }
  for(const mutate of [
    v=>v.items.pop(),v=>v.items.push({...v.items[0],id:undefined}),v=>v.items[1].id=v.items[0].id,
    v=>v.items[1].title='其他标题',v=>v.items.reverse().map((row,n)=>row.title=due[n].title),
    v=>v.items[1].evidence='没有记录',v=>v.items[1].evidence=checks[0]+' ',v=>v.items[0].status='DEFERRED',
    v=>v.items[1].evidence='运行库存组件测试失败',v=>v.items[0].verification='INTEGRATION'
  ]){
    const m=manifest();mutate(m.quality);
    assert.ok(qualityIssue(m,rules));
  }
  assert.match(qualityIssue({...good,evidence:JSON.stringify({implementation:'notApplicable',detail})},rules),/不涉及/);
  assert.equal(qualityIssue({outcome:'blocked'},rules),undefined);
});

test('真实隔离 Git 前端复验核对既有实现、报告和全部分支，未改动不推送，版本漂移和隐藏改动均拦截',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-web-recheck-')));
  const path=process.env.PATH,real=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  t.after(()=>{process.env.PATH=path;rmSync(root,{recursive:true,force:true});});
  const git=(...args)=>execFileSync(real,['-C',root,'-c','user.name=Test','-c','user.email=test@example.org',...args],
    {encoding:'utf8',stdio:'pipe'}).trim();
  const i=input();
  git('init','-b','release','seed');
  writeFileSync(join(root,'seed','.gitignore'),'scratch.js\n');
  git('-C','seed','add','.');
  git('-C','seed','commit','-m','baseline');
  const before=git('-C','seed','rev-parse','HEAD');
  mkdirSync(join(root,'retail'));
  for(const r of i.repositories){
    const dest=r.path+'.git';
    if(r.kind==='code'){
      writeFileSync(join(root,'seed','App.ts'),'export const page = 2;\n');
      git('-C','seed','add','.');
      git('-C','seed','commit','-m','Steer '+i.task+' code step '+(i.step+1)+' event '+i.frontendRecheck.event);
      i.frontendRecheck.head=git('-C','seed','rev-parse','HEAD');
      i.frontendRecheck.successors=[];
      for(const event of ['103','105','106']){
        writeFileSync(join(root,'seed','Mobile.swift'),'let lastUpdate = '+event+'\n');
        git('-C','seed','add','.');
        git('-C','seed','commit','-m','Steer '+i.task+' code step 7 event '+event);
        i.frontendRecheck.successors.push({event,step:6,head:git('-C','seed','rev-parse','HEAD')});
      }
    }
    git('clone','--bare','seed',dest);
    git('-C',dest,'update-ref','refs/heads/steer/'+i.task+'/'+r.kind,'HEAD');
  }
  const head=i.frontendRecheck.successors.at(-1).head;
  i.branchPolicy.heads=[[before,before],[head,head]];
  // 只使用临时裸仓和临时身份，拒绝任何实际推送。
  writeFileSync(join(root,'git'),'#!/bin/sh\nexport GIT_ALLOW_PROTOCOL=file\ncase " $* " in *" push "*) exit 2;; esac\nexec "'+real+
    '" -c "url.file://'+root+'/.insteadOf=https://github.com/" "$@"\n',{mode:0o700});
  writeFileSync(join(root,'gh'),'#!/bin/sh\n[ "$4" = user ] && echo fixture\n',{mode:0o700});
  process.env.PATH=root+':'+path;
  const job={rule:{},context:{events:[{id:'steer-202'}]},development:i};
  const scope=await prepareGithub({...isolate(root,job),home:root},job);
  const {cwd,name,task,event}=scope;
  const pathReport=join(cwd,filename);
  const save=content=>{
    writeFileSync(pathReport,content);
    writeFileSync(join(cwd,name),JSON.stringify({...manifest(),task,event,files:[{name:filename,sha256:sha(content)}]}));
  };
  const check=()=>spawnSync(process.execPath,['.steer-check.mjs'],{cwd,encoding:'utf8'});
  const send=()=>deliver(scope,'两项库存动作原版复验通过',async()=>{});
  save(detail);
  assert.match(check().stderr,/原文/);
  await assert.rejects(send(),/原文/);
  save(report);
  assert.equal(check().status,0);
  assert.throws(()=>prove(scope,'库存复验'),/未开放/);
  writeFileSync(pathReport,report+'修改');
  await assert.rejects(send(),/摘要不符/);
  save(report);
  i.frontendRecheck.event='102';
  await assert.rejects(send(),/同岗实现记录不符/);
  i.frontendRecheck.event='101';
  const extra=join(scope.repos[1].dir,'scratch.js');
  writeFileSync(extra,'generated');
  await assert.rejects(send(),/额外文件/);
  rmSync(extra);
  const actual=join(scope.repos[1].dir,'App.ts');
  const original=readFileSync(actual);
  writeFileSync(actual,'different');
  await assert.rejects(send(),/未列入清单/);
  writeFileSync(actual,original);
  const {output}=await send();
  const receipt=JSON.parse(output);
  assert.equal(receipt.codeRepository,undefined);
  assert.equal(JSON.parse(receipt.evidence).implementation,'rechecked');
  assert.deepEqual(receipt.github,[[before,before],[head,head]]);
  assert.equal(receipt.files[0].content,report);
  git('-C',i.repositories[0].path+'.git','update-ref','-d',scope.repos[0].ref);
  await assert.rejects(send(),/远端有新提交/);
});

test('同仓双父实作逐笔核对后续岗位，禁止漏项、错岗、中途改回、重命名、链接和额外合并',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'steer-check-chain-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',['-C',dir,'-c','user.name=Test','-c','user.email=test@example.org',...args],
    {encoding:'utf8',stdio:'pipe'}).trim();
  const i=input(),repo={dir,meta:join(dir,'.git'),kind:'code',localSource:true};
  i.repositories.shift();
  i.frontendRecheck.repository=0;
  const add=(path,text,mode='100644')=>{
    writeFileSync(join(dir,'temp'),text);
    const id=git('hash-object','-w','temp');
    rmSync(join(dir,'temp'));
    git('update-index','--add','--cacheinfo',mode,id,path);
  };
  git('init','-b','main');
  add('inventory.ts','initial');
  const base=git('commit-tree',git('write-tree'),'-m','seed');
  add('help.md','current');
  const upstream=git('commit-tree',git('write-tree'),'-p',base,'-m','upstream');
  const save=(event,step,...parents)=>({event,step,head:git('commit-tree',git('write-tree'),
    ...parents.flatMap(p=>['-p',p]),'-m','Steer '+i.task+' code step '+(step+1)+' event '+event)});
  add('inventory.ts','ready');
  const origin=save('101',i.step,base,upstream);
  i.frontendRecheck.head=origin.head;
  const send=(...chain)=>{
    const head=(chain.at(-1)||origin).head;
    i.branchPolicy.heads=[[head,head]];
    i.frontendRecheck.successors=chain;
    return checkFrontendRecheck({task:i.task,event:'499',input:i,repos:[{...repo,before:head,remote:head}]},[[head,head]]);
  };
  await send();
  add('mobile.swift','one');
  const one=save('102',6,origin.head);
  add('mobile.swift','two');
  const two=save('103',6,one.head);
  await send(one,two);
  for(const chain of [[two],[one,{...two,step:8}],[one,{...two,event:one.event}],[one,{...two,step:i.step}],
    [one,{...two,event:'499'}],[one,save('104',6,one.head,base)]])
    await assert.rejects(send(...chain),/原版复验/);
  add('inventory.ts','temporary');
  const overlap=save('105',6,two.head);
  add('inventory.ts','ready');
  add('mobile.swift','three');
  await assert.rejects(send(one,two,overlap,save('106',6,overlap.head)),/原版复验/);
  add('new.swift','mobile.swift','120000');
  await assert.rejects(send(one,two,save('107',6,two.head)),/原版复验/);
  git('read-tree',two.head);
  git('update-index','--force-remove','mobile.swift');
  add('renamed.swift','two');
  await assert.rejects(send(one,two,save('108',6,two.head)),/原版复验/);
});


test('原版复验须绑定当前岗位，客户端不借用前端旧授权，返工与错误类别不开放',()=>{
  const i=input();
  i.config.key=9;
  i.frontendRecheck.roleKey=9;
  assert.equal(frontendRecheckAllowed(i),true);
  assert.equal(qualityIssue(manifest(),qualityRules(i)),undefined);
  assert.match(qualityGuide(i),/本岗位既有实现/);
  for(const key of [8,13,24,99]){
    assert.equal(frontendRecheckAllowed({...i,config:{...i.config,key}}),false);
  }
  i.config.key=i.frontendRecheck.roleKey=13;
  assert.equal(frontendRecheckAllowed(i),false);
});

test('后端同岗复验必须覆盖全部原始 Java 输入，通用待办也不可绕过节点检查',()=>{
  const i=input();
  i.config.key=i.frontendRecheck.roleKey=8;
  i.quality.kind='java';
  assert.equal(frontendRecheckAllowed(i),true);
  const receipt=()=>({outcome:'completed',evidence:manifest().evidence,files:[{name:filename,content:report}]});
  const main={prefix:'code/orders'},extra={prefix:'code/inventory'};
  const evidence=new Map();
  const failures=new Map();
  const s={input:i,originalFiles:new Map([[main.prefix+'/A.java','1'],[extra.prefix+'/B.java','2']]),
    verification:{plan:{kind:'java',repos:[main,extra]},evidence,failures}};
  assert.throws(()=>confirmQuality(i,manifest(),receipt()),/Java/);
  assert.throws(()=>validateChecks(s,receipt(),false),/尚未完成实测/);
  evidence.set(main.prefix,{summary:'订单通过',files:new Map([['A.java','1']])});
  assert.throws(()=>validateChecks(s,receipt(),false),/尚未完成实测/);
  failures.set(extra.prefix,{summary:'库存断言问题',files:new Map([['B.java','2']])});
  assert.throws(()=>validateChecks(s,receipt(),false),/实测未通过/);
  failures.clear();
  evidence.set(extra.prefix,{summary:'库存通过',files:new Map([['B.java','3']])});
  assert.throws(()=>validateChecks(s,receipt(),false),/尚未完成实测/);
  evidence.get(extra.prefix).files.set('B.java','2');
  const good=receipt();
  validateChecks(s,good,false);
  assert.equal(good.checks.passed,true);
  assert.equal(good.checks.summary,'订单通过 库存通过');
  confirmQuality(i,manifest(),good);
  i.quality.due[0].kind='java';
  assert.equal(frontendRecheckAllowed(i),true);
  const m=manifest();
  assert.ok(qualityIssue(m,qualityRules(i)));
  m.quality.items[0].kind='java';
  confirmQuality(i,m,good);
});
