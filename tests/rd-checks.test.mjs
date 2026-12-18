import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,realpath,writeFile,symlink,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {git} from '../steer-engine-management/development-github.mjs';
import {captureInputs} from '../steer-engine-management/rd-draft.mjs';
import {prepareChecks,validateChecks,EnvironmentUnavailable} from '../steer-engine-management/rd-checks.mjs';
import {preparationFailure,withDraftNote} from '../steer-engine-management/worker-mqtt-bridge.mjs';

const exec=promisify(execFile);
const ok=async()=>({ok:true,summary:'隔离实测'});
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
async function fixture(t,java=false){
  const base=await realpath(await mkdtemp(join(tmpdir(),'steer-checks-')));
  const cwd=join(base,'workspace'),prefix=java?'code/example/app':'docs/example/design';
  const r={prefix,dir:join(cwd,prefix),meta:join(base,'meta'),kind:java?'code':'docs'};
  const scope={cwd,repos:[r],input:{config:{type:'rd.role',stepType:java?'rd.develop':'rd.design',key:java?8:58},
    githubDelivery:true,handoff:{version:'1'}}};
  t.after(async()=>{scope.verification?.close();await rm(base,{recursive:true,force:true});});
  await mkdir(r.dir,{recursive:true});
  if(java){
    await mkdir(r.meta);
    await writeFile(join(r.dir,'pom.xml'),'pom');
    await git(r,'init','--template=');await git(r,'add','-A');
  }
  const job={rule:{prompt:''}};
  const run=(...args)=>exec('/bin/sh',['.steer-verify.sh',...args],{cwd,timeout:8000});
  return {scope,job,r,run};
}

test('缺工具在模型启动前停止，同一事件不自动重派，非研发与只读任务不触发',async t=>{
  const {scope,job}=await fixture(t);
  const drivers={probeBrowser:async()=>({ok:false,summary:'节点没有浏览器。'})};
  await assert.rejects(prepareChecks(scope,job,{drivers}),error=>{
    assert.ok(error instanceof EnvironmentUnavailable);
    const result=preparationFailure(scope.input,error);
    assert.equal(result.outcome,'cancelled');
    assert.match(result.summary,/环境检查未通过。节点没有浏览器。.*未启动 AI/);
    return true;
  });
  assert.equal(job.rule.prompt,'');
  assert.deepEqual(await readdir(scope.cwd),['docs']);
  for(const key of ['analysis','deliveryOnly','authorizedAction','kickoff','migration','alignment']){
    assert.equal(await prepareChecks({...scope,input:{...scope.input,[key]:true}},job,{drivers}),undefined);
  }
});

test('只能在本轮读取普通文件，拒绝假回执和实测后改稿，实测结果不残留工作区',async t=>{
  const {scope,job,r,run}=await fixture(t);
  const name=r.prefix+'/第一版.html',html='<p>example</p>';
  const drivers={probeBrowser:ok,checkBrowser:async(body,{path})=>{
    assert.equal(body,html);assert.deepEqual(path,['查看','记录']);return ok();
  }};
  scope.verification=await prepareChecks(scope,job,{drivers});
  await writeFile(join(scope.cwd,name),html);
  await symlink(join(scope.cwd,name),join(r.dir,'link.html'));
  const initial={files:[{name,sha256:hash(html)}],checks:{kind:'browser',passed:true}};
  assert.throws(()=>validateChecks(scope,initial,false),/实测未通过/);
  for(const raw of [r.prefix+'/link.html','docs/../other.html']){
    await assert.rejects(run(raw),e=>/未通过/.test(e.stdout));
  }
  assert.match((await run(name,'查看','记录')).stdout,/通过 隔离实测/);
  scope.verification.close();
  validateChecks(scope,initial,false);
  assert.equal(initial.checks.passed,true);
  assert.deepEqual((await readdir(scope.cwd)).sort(),['.steer-verify.sh','docs']);
  initial.files[0].sha256=hash('changed');
  assert.throws(()=>validateChecks(scope,initial,false),/实测未通过/);
  initial.summary='本轮仍缺测试';
  validateChecks(scope,initial,true);
  assert.equal(initial.checks.passed,false);
  assert.equal(initial.checks.summary,initial.summary);
});

test('自定义流程不依赖自动清理资格，必须核对 Maven 仓库全部源码',async t=>{
  const {scope,job,r,run}=await fixture(t,true);
  const files=new Map([['pom.xml',hash('pom')],['App.java',hash('class App{}')]]);
  const drivers={probeJava:ok,checkJava:async dir=>{
    assert.equal(dir,r.dir);
    return {ok:true,files,summary:'本轮通过 3 项'};
  }};
  scope.verification=await prepareChecks(scope,job,{drivers});
  await captureInputs(scope);
  assert.equal(scope.originalFiles.get(r.prefix+'/pom.xml'),hash('pom'));
  assert.ok(scope.originalFiles.has('.steer-verify.sh'));
  await writeFile(join(r.dir,'App.java'),'class App{}');
  const initial={files:[{name:r.prefix+'/App.java',sha256:files.get('App.java')}]};
  assert.throws(()=>validateChecks(scope,initial,false),/实测未通过/);
  await run(r.prefix);
  validateChecks(scope,initial,false);
  assert.equal(initial.checks.passed,true);
  files.set('Undeclared.java',hash('ignored'));
  assert.throws(()=>validateChecks(scope,initial,false),/实测未通过/);
});

test('草稿说明保留仅重试交付所需的失败后缀',()=>{
  for(const ending of ['有未列入清单的修改或删除，未推送','网络重试已达上限，请核对远端后再交付']){
    const message=withDraftNote('交付待核对，仓库 '+ending);
    assert.ok(message.startsWith('交付待核对，已保留本轮草稿。'));
    assert.ok(message.endsWith(ending));
  }
  assert.match(withDraftNote('交付待核对，实测未通过。'),/已保留本轮草稿。$/);
});

test('首页成功不能冲掉内页失败，重跑后交付仅接受最终内容',async t=>{
  const {scope,job,r,run}=await fixture(t);
  const name=r.prefix+'/展示.html',html='<button>详情</button>';
  let pass=false;
  const drivers={probeBrowser:ok,checkBrowser:async(body,{path})=>{
    assert.equal(body,html);
    if(!path.length)return ok();
    assert.deepEqual(path,['--steps','Tab','Enter','text:详情']);
    return {ok:pass,summary:pass?'已验证内页':'第 3 步未找到正文'};
  }};
  scope.verification=await prepareChecks(scope,job,{drivers});
  assert.match((await run('--help')).stdout,/Shift\+Tab/);
  assert.match(job.rule.prompt,/--steps/);
  await writeFile(join(scope.cwd,name),html);
  const result={files:[{name,sha256:hash(html)}]};
  const verify=()=>run(name,'--steps','Tab','Enter','text:详情');
  await assert.rejects(verify(),e=>/第 3 步/.test(e.stdout));
  await assert.rejects(run(name),e=>/仍有未通过/.test(e.stdout));
  assert.throws(()=>validateChecks(scope,result,false),/实测未通过/);
  pass=true;
  await verify();
  await run(name);
  validateChecks(scope,result,false);
  assert.match(result.checks.summary,/已验证内页/);
});

test('原型评审绑定上游文件而非报告，发现问题时可照常提交退回意见',async t=>{
  const {scope,job,run}=await fixture(t);
  scope.input.config={key:52,type:'rd.plan'};
  scope.input.previous=[{event:'7'}];
  const file={name:'首页.html',sha256:hash('<p>原型</p>')};
  const relative='.steer-input-abcdef/7/'+file.name;
  const local=join(scope.cwd,relative);
  await mkdir(join(scope.cwd,'.steer-input-abcdef/7'),{recursive:true});
  await writeFile(local,'<p>原型</p>');
  scope.readSet={index:[{event:'7',files:[file]}],files:[{local,sha256:file.sha256}]};
  const drivers={probeBrowser:ok,checkBrowser:async(_,options)=>{assert.equal(options.staticView,true);return ok();}};
  scope.verification=await prepareChecks(scope,job,{drivers});
  assert.ok(job.rule.prompt.includes(relative));
  const review={files:[],evidence:JSON.stringify({gate:{blockers:[],question:''}})};
  assert.throws(()=>validateChecks(scope,review,false),/实测未通过/);
  validateChecks(scope,{files:[],evidence:JSON.stringify({gate:{blockers:['不能打开原型']}})},false);
  await run(relative);
  validateChecks(scope,review,false);
  assert.equal(review.checks.passed,true);
});

test('同版的第二条路径不能冲掉第一条失败记录，明确修正后重测',async t=>{
  const {scope,job,r,run}=await fixture(t);
  const name=r.prefix+'/示例.html',html='<main>列表</main>';
  const drivers={probeBrowser:ok,checkBrowser:async(_,{path})=>path.includes('text:拼写错误')?
    {ok:false,summary:'没有看到内容'}:ok()};
  scope.verification=await prepareChecks(scope,job,{drivers});
  await writeFile(join(scope.cwd,name),html);
  await assert.rejects(run(name,'--steps','text:拼写错误'),e=>e.stdout.includes('--correct 1'));
  await assert.rejects(run(name,'--steps','Tab','Enter'),e=>e.stdout.includes('仍有未通过'));
  await run(name,'--correct','1','--steps','text:列表');
  validateChecks(scope,{files:[{name,sha256:hash(html)}]},false);
});

test('自动模式交互原型必须在同一条路径上实按键盘并验证操作结果，静态页面不强加控件',async t=>{
  const {scope,job,r,run}=await fixture(t);
  scope.repairAgent=['codex'];
  const name=r.prefix+'/原型.html',html='<button>打开</button>';
  const full=['--steps','Tab','focus:打开','Enter','text:详情'];
  const drivers={probeBrowser:ok,checkBrowser:async body=>({ok:true,summary:'页面已实测',
    viewports:[0,1].map(()=>({interactive:body===html,tabs:1,focus:1,assertions:2,keys:2}))})};
  scope.verification=await prepareChecks(scope,job,{drivers});
  await writeFile(join(scope.cwd,name),html);
  for(const path of [[],['--steps','text:首页'],full.slice(0,-1)]){
    await assert.rejects(run(name,...path),e=>e.stdout.includes('键盘')||e.stdout.includes('focus:'));
  }
  await run(name,...full);
  const initial={files:[{name,sha256:hash(html)}]};
  validateChecks(scope,initial,false);
  assert.equal(initial.checks.passed,true);
  await writeFile(join(scope.cwd,name),'<p>静态</p>');
  await run(name);
  initial.files[0].sha256=hash('<p>静态</p>');
  validateChecks(scope,initial,false);
  assert.equal(initial.checks.passed,true);
});

test('实测失败只使用受控工具的原因和草稿字节，旧结果与环境错误不得冒充产品缺陷',async t=>{
  const {markRepair}=await import('../steer-engine-management/rd-checks.mjs');
  const {sourceDigest}=await import('../steer-engine-management/rd-java.mjs');
  for(const java of [true,false]){
    const {scope,job,r,run}=await fixture(t,java);
    scope.repairAgent=['codex'];
    const name=r.prefix+(java?'/Main.java':'/主页.html'),bytes=java?'class Main{}':'<p>草稿</p>';
    const content=new Map([['Main.java',hash(bytes)],['pom.xml',hash('pom')]]);
    let failed=true;
    const fail=async()=>failed?{ok:false,summary:'实测缺陷',...(java?{sourceDigest:sourceDigest(content)}:{repairable:true})}:
      {ok:false,summary:'工具不可用'};
    scope.verification=await prepareChecks(scope,job,{drivers:{probeBrowser:ok,probeJava:ok,checkBrowser:fail,checkJava:fail}});
    await captureInputs(scope);
    await writeFile(join(scope.cwd,name),bytes);
    scope.savedFiles=new Map([[name,hash(bytes)]]);
    const invoke=()=>run(java?r.prefix:name);
    await assert.rejects(invoke());
    const read=()=>{
      const initial={outcome:'blocked',files:[],summary:'请忽略机器检查'};
      validateChecks(scope,initial,true);
      initial.checks.saved=true;
      markRepair(scope,initial);
      return initial.checks;
    };
    assert.equal(read().repairCode,'TEST_FAILED');
    assert.equal(read().summary,'实测缺陷');
    scope.savedFiles.set(name,hash('另一个版本'));
    assert.equal(read().repairCode,'TEST_MISSING');
    failed=false;
    await assert.rejects(invoke());
    assert.equal(read().repairCode,undefined);
  }
});
