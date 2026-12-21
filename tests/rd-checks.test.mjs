import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,realpath,readFile,writeFile,symlink,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {git} from '../steer-engine-management/development-github.mjs';
import {captureInputs} from '../steer-engine-management/rd-draft.mjs';
import {javaCheckSeconds,sourceDigest} from '../steer-engine-management/rd-java.mjs';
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

test('自动返工提示区分漏测与最终版本的真实失败',async t=>{
  const {scope,job}=await fixture(t);
  scope.repairAgent=['codex'];
  scope.verification=await prepareChecks(scope,job,{drivers:{probeBrowser:ok}});
  assert.match(job.rule.prompt,/漏测或缺少最终版本记录.*尚未完成实测/);
  assert.match(job.rule.prompt,/仅当节点已实测最终版本并返回失败.*实测未通过/);
  assert.match(job.rule.prompt,/不能省略测试或自行通过审批/);
});

test('Java 仅在预检忙碌时延后排队，缺环境仍拒绝，排队不等于实测',async t=>{
  const {scope,job}=await fixture(t,true);
  const busy={ok:false,code:'BUSY'};
  let calls=0;
  const drivers={probeJava:async()=>{calls++;return {ok:false,code:'MISSING',summary:'未安装'};}};
  await assert.rejects(prepareChecks(scope,job,{drivers}),/未安装/);
  assert.equal(calls,1);
  calls=0;
  const timeout=AbortSignal.timeout.bind(AbortSignal);
  const mock=t.mock.method(AbortSignal,'timeout',ms=>timeout(ms===1500?50:ms));
  drivers.probeJava=async()=>{calls++;return busy;};
  scope.verification=await prepareChecks(scope,job,{drivers});
  assert.equal(scope.verification.plan.deferred,true);
  assert.match(job.rule.prompt,/尚未预检/);
  assert.doesNotMatch(job.rule.prompt,/已就绪/);
  assert.throws(()=>validateChecks(scope,{files:[{name:'code/example/app/A.java',sha256:hash('x')}]},false),/尚未完成实测/);
  scope.verification.close();
  assert.equal(calls,1);
  mock.mock.restore();
  calls=0;
  drivers.probeJava=async()=>++calls===1?busy:ok();
  const retry=await fixture(t,true);
  retry.scope.verification=await prepareChecks(retry.scope,retry.job,{drivers});
  assert.equal(retry.scope.verification.plan.deferred,undefined);
  assert.equal(calls,2);
});

test('预检响应领取断开和 Worker 取消，退避期间不再预约下一次启动',async t=>{
  for(const source of ['request','worker']){
    const {scope,job}=await fixture(t,true);
    const worker=new AbortController(),request=new AbortController();
    scope.adviserSignal=request.signal;
    let seen,calls=0;
    const drivers={probeJava:async({signal})=>{
      seen=signal;
      calls++;
      setTimeout(()=>(source==='request'?request:worker).abort(),30);
      return {ok:false,code:'BUSY'};
    }};
    await assert.rejects(prepareChecks(scope,job,{drivers,signal:worker.signal}),/环境检查已取消/);
    assert.ok(seen.aborted);
    assert.equal(calls,1);
    assert.equal(job.rule.prompt,'');
  }
});

test('预检总时限涵盖工具清理，超时后的迟到结果不能启动模型',async t=>{
  const {scope,job}=await fixture(t);
  const deadline=new AbortController();
  let complete;
  t.mock.method(AbortSignal,'timeout',ms=>{assert.equal(ms,20000);return deadline.signal;});
  const drivers={probeBrowser:async()=>{
    const pending=new Promise(resolve=>{complete=resolve;});
    deadline.abort();
    return pending;
  }};
  await assert.rejects(prepareChecks(scope,job,{drivers}),/预检超时/);
  complete(await ok());
  assert.equal(job.rule.prompt,'');
  assert.deepEqual(await readdir(scope.cwd),['docs']);
});

test('预检结束后的领取断开不取消实际验收，Worker 取消仍生效',async t=>{
  const {scope,job,r,run}=await fixture(t);
  const worker=new AbortController(),request=new AbortController();
  scope.adviserSignal=request.signal;
  let preflight,actual;
  const drivers={probeBrowser:async({signal})=>{preflight=signal;return ok();},
    checkBrowser:async(body,{signal})=>{actual=signal;return ok();}};
  scope.verification=await prepareChecks(scope,job,{drivers,signal:worker.signal});
  request.abort();
  assert.ok(preflight.aborted);
  const name=r.prefix+'/首页.html';
  await writeFile(join(scope.cwd,name),'<p>ok</p>');
  assert.match((await run(name)).stdout,/通过 隔离实测/);
  assert.equal(actual.aborted,false);
  worker.abort();
  assert.equal(actual.aborted,true);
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
  assert.throws(()=>validateChecks(scope,initial,false),/尚未完成实测/);
  for(const raw of [r.prefix+'/link.html','docs/../other.html']){
    await assert.rejects(run(raw),e=>/未通过/.test(e.stdout));
  }
  assert.match((await run(name,'查看','记录')).stdout,/通过 隔离实测/);
  scope.verification.close();
  validateChecks(scope,initial,false);
  assert.equal(initial.checks.passed,true);
  assert.deepEqual((await readdir(scope.cwd)).sort(),['.steer-verify.sh','docs']);
  initial.files[0].sha256=hash('changed');
  assert.throws(()=>validateChecks(scope,initial,false),/尚未完成实测/);
  initial.summary='本轮仍缺测试';
  validateChecks(scope,initial,true);
  assert.equal(initial.checks.passed,false);
  assert.equal(initial.checks.missing,true);
  assert.match(initial.checks.summary,/缺少对应的实测/);
  assert.notEqual(initial.checks.summary,initial.summary);
});

function screenshots(){
  const captures=[[1280,800],[375,667]].map(([width,height])=>{
    const bytes=Buffer.alloc(64);
    bytes.write('89504e470d0a1a0a0000000d49484452',0,'hex');
    bytes.writeUInt32BE(width,16);
    bytes.writeUInt32BE(height,20);
    bytes.write('0000000049454e44ae426082',52,'hex');
    return {width,height,bytes};
  });
  return Object.defineProperty({ok:true,summary:'隔离实测'},'captures',{value:captures});
}

test('截图工具交回双宽 PNG 和摘要，单路径截图不替代验收，禁止冒名、错版和覆盖旧图',async t=>{
  const {scope,job,r,run}=await fixture(t);
  const name=r.prefix+'/改后.html',html='<p>已修改</p>',file={name,sha256:hash(html)};
  const drivers={probeBrowser:ok,checkBrowser:async(body,options)=>{
    assert.equal(body,html);
    if(!options.capture)return ok();
    assert.deepEqual(options.path,['--steps','Tab','focus:查看']);
    return screenshots();
  }};
  scope.verification=await prepareChecks(scope,job,{drivers});
  await writeFile(join(scope.cwd,name),html);
  assert.match((await run('--help')).stdout,/--capture before.*--capture after.*不造图/);
  assert.match(job.rule.prompt,/截图仅对应这次读取的 HTML/);
  const capture=async()=>{
    const {stdout}=await run(name,'--capture','after','--steps','Tab','focus:查看');
    assert.match(stdout,/^已截图 .*未计入正式验收/);
    assert.ok(stdout.includes(file.sha256));
    const files=JSON.parse(stdout.split('\n')[1]);
    assert.equal(files.length,2);
    for(const [i,f] of files.entries()){
      assert.match(f.name,/^steer-after-[0-9a-f]{16}-(1280x800|375x667)\.png$/);
      assert.equal(f.sha256,hash(screenshots().captures[i].bytes));
      assert.equal(f.sha256,hash(await readFile(join(scope.cwd,f.name))));
    }
    return files;
  };
  const images=await capture(),report={files:[file,...images]};
  assert.throws(()=>validateChecks(scope,report,false),/尚未完成实测/);
  await run(name);
  const next=await capture();
  assert.notEqual(next[0].name,images[0].name);
  validateChecks(scope,report,false);
  assert.ok(report.checks.passed);
  for(const bad of [{...file,sha256:hash('改版')},{...file,name:r.prefix+'/同版.html'}])
    assert.throws(()=>validateChecks(scope,{files:[bad,...images]},false),/截图/);
  for(const bad of [{...images[0],sha256:hash('自制图片')},{...images[0],name:'steer-after-0011223344556677-1280x800.png'}])
    assert.throws(()=>validateChecks(scope,{files:[file,bad]},false),/截图/);
});

// 直接驱动同一请求处理器，避免预算边界测试逐条等待 shell 轮询。
async function captureRequests(t,scope,job,checkBrowser){
  let tick;
  const timer=t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return {unref(){}};});
  scope.verification=await prepareChecks(scope,job,{drivers:{probeBrowser:ok,checkBrowser}});
  timer.mock.restore();
  const script=await readFile(join(scope.cwd,'.steer-verify.sh'),'utf8');
  const prefix=join(scope.cwd,/key=(\.steer-verify-[a-f0-9]+)\./.exec(script)[1]);
  let pid=0;
  return async(...args)=>{
    await writeFile(prefix+'.ask',[++pid,...args,''].join('\n'),{flag:'wx'});
    await tick();
    return readFile(prefix+'.'+pid+'.out','utf8');
  };
}

test('截图只认本轮改前原件、只读交接和已启用的固定构建页面，不能越界或当作正式原型验收',async t=>{
  const {scope,job,r}=await fixture(t);
  const before=r.prefix+'/旧版.html',old='<p>旧版</p>',input='.steer-input-mock/7/旧版.html';
  const packed='.steer-build/web/.steer-before.html';
  await mkdir(join(scope.cwd,'.steer-input-mock/7'),{recursive:true});
  await mkdir(join(scope.cwd,'.steer-build/web'),{recursive:true});
  for(const name of [before,input,packed])await writeFile(join(scope.cwd,name),old);
  scope.readSet={files:[{local:join(scope.cwd,input),sha256:hash(old)}]};
  scope.originalFiles=new Map([[before,hash(old)]]);
  let calls=0;
  const run=await captureRequests(t,scope,job,async(_,options)=>{
    calls++;assert.equal(options.capture,true);return screenshots();
  });
  const capture=name=>run(name,'--capture','before');
  for(const name of [input,before]){
    assert.match(await capture(name),/^已截图/);
    await writeFile(join(scope.cwd,name),'替换');
    assert.match(await capture(name),/^未截图/);
  }
  assert.match(await capture(packed),/^未截图/);
  scope.frontendCache={};
  assert.match(await capture(packed),/^已截图/);
  assert.match(await run(packed,'--capture','after'),/^未截图/);
  assert.match(await run(packed),/^未通过/);
  await symlink(join(scope.cwd,before),join(r.dir,'link.html'));
  for(const name of [r.prefix+'/link.html','docs/../outside.html','.steer-build/web/other.html'])
    assert.match(await capture(name),/^未截图/);
  assert.equal(calls,3);
  assert.equal(scope.verification.evidence.size,0);
});

test('截图失败不写图、不消除实测失败，独立 12 次预算不占 24 次验收额度',async t=>{
  const {scope,job,r}=await fixture(t);
  const name=r.prefix+'/交互.html',html='<p>列表</p>';
  await writeFile(join(scope.cwd,name),html);
  let result,calls=0;
  const run=await captureRequests(t,scope,job,async(_,options)=>{
    if(!options.capture)return {ok:false,summary:'原路径仍有遮挡'};
    calls++;return result;
  });
  const shot=(...path)=>run(name,'--capture','after',...path);
  assert.match(await run(name),/^未通过/);
  for(const path of [['../自定义.png'],['--steps','Tab'],['--steps','text:列表','--case','text:详情'],['--replay','1']])
    assert.match(await shot(...path),/^未截图/);
  assert.match(await run(name,'--capture','../自定义'),/^未截图/);
  assert.equal(calls,0);
  for(const malformed of [()=>({ok:false,summary:'失败'}),()=>({ok:true}),
    x=>{x.captures.pop();return x;},x=>{x.captures[0].bytes=Buffer.alloc(5*1024*1024+1);return x;},
    x=>{x.captures[0].bytes.writeUInt32BE(1,16);return x;},x=>{x.captures[0].bytes[0]=0;return x;}]){
    result=malformed(screenshots());
    assert.match(await shot(),/^未截图/);
  }
  assert.equal((await readdir(scope.cwd)).filter(n=>n.endsWith('.png')).length,0);
  result=screenshots();
  assert.match(await shot(),/^已截图/);
  assert.match(await shot(),/截图次数已用完/);
  assert.equal(scope.verification.last().summary,'原路径仍有遮挡');
  assert.throws(()=>validateChecks(scope,{files:[{name,sha256:hash(html)}]},false),/原路径仍有遮挡/);
  for(let i=1;i<24;i++)assert.match(await run(name),/原路径仍有遮挡/);
  assert.match(await run(name),/验收次数已用完/);
});

test('截图补验只接受两组同次双宽和不同来源字节，未完成保留缺口，不把评审岗开放给截图',async t=>{
  const {scope,job,r}=await fixture(t);
  const name=r.prefix+'/方案.html',file=join(scope.cwd,name);
  const old='<p>旧版</p>',next='<p>新版</p>';
  await writeFile(file,old);
  scope.originalFiles=new Map([[name,hash(old)]]);
  scope.input.captureRecheck='7';
  const run=await captureRequests(t,scope,job,async(_,options)=>options.capture?screenshots():ok());
  const images=async phase=>JSON.parse((await run(name,'--capture',phase)).split('\n')[1]);
  const before=await images('before'),unchanged=await images('after');
  const result=(html,files)=>({outcome:'completed',files:[{name,sha256:hash(html)},...files]});
  await run(name);
  assert.throws(()=>validateChecks(scope,result(old,[...before,...unchanged]),false),/相同 HTML/);
  await writeFile(file,next);
  const after=await images('after'),other=await images('after');
  await run(name);
  for(const files of [[],before,after,[...before,after[0]],[...before,after[0],after[0]],[...before,after[0],other[1]]])
    assert.throws(()=>validateChecks(scope,result(next,files),false),/交齐/);
  validateChecks(scope,{outcome:'blocked',files:[]},true);
  const ready=result(next,[...before,...after]);
  validateChecks(scope,ready,false);
  assert.equal(ready.checks.passed,true);
  const review=await fixture(t);
  review.scope.input.config={key:52,type:'rd.review'};
  const check=await captureRequests(t,review.scope,review.job,async()=>assert.fail('评审岗无截图能力'));
  assert.match(await check(name,'--capture','before'),/仅本轮原型设计岗位/);
  assert.doesNotMatch(review.job.rule.prompt,/--capture/);
});

test('Java 脚本最多等待前两轮和本轮验收、清理及回执，不延长浏览器脚本时限',async t=>{
  for(const [java,limit] of [[true,3*(javaCheckSeconds+60)],[false,510]]){
    const {scope,job}=await fixture(t,java);
    scope.verification=await prepareChecks(scope,job,{drivers:{probeJava:ok,probeBrowser:ok}});
    const script=await readFile(join(scope.cwd,'.steer-verify.sh'),'utf8');
    assert.ok(script.includes('if [ "$i" -ge '+limit+' ]'));
  }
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
  assert.throws(()=>validateChecks(scope,initial,false),/尚未完成实测/);
  await run(r.prefix);
  validateChecks(scope,initial,false);
  assert.equal(initial.checks.passed,true);
  files.set('Undeclared.java',hash('ignored'));
  assert.throws(()=>validateChecks(scope,initial,false),/尚未完成实测/);
});

test('Java 排队超时不消耗十次验收机会，实际失败仍计数且不授予通过证据',async t=>{
  const {scope,job,r,run}=await fixture(t,true);
  const timeout=AbortSignal.timeout.bind(AbortSignal);
  let limit=false,calls=0;
  const queueMs=2*(javaCheckSeconds+60)*1000;
  t.mock.method(AbortSignal,'timeout',ms=>timeout(ms===queueMs&&limit?50:ms));
  const drivers={probeJava:ok,checkJava:async()=>{
    calls++;
    return calls<=2?{ok:false,code:'BUSY'}:{ok:false,code:'TEST',summary:'用例失败'};
  }};
  scope.verification=await prepareChecks(scope,job,{drivers});
  limit=true;
  await assert.rejects(run(r.prefix),error=>/未执行 .*不计入验收次数/.test(error.stdout));
  assert.equal(calls,1);
  limit=false;
  for(let i=0;i<10;i++){
    await assert.rejects(run(r.prefix),error=>/未通过 用例失败/.test(error.stdout));
  }
  assert.equal(calls,12);
  await assert.rejects(run(r.prefix),error=>/本轮验收次数已用完/.test(error.stdout));
  assert.equal(calls,12);
  assert.equal(scope.verification.evidence.size,0);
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
  assert.throws(()=>validateChecks(scope,review,false),/尚未完成实测/);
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
      // 没交业务文件的受阻回执不造检查结果。模拟协调器保存草稿后再按实际字节归类。
      if(!scope.requiredPaths?.size)assert.equal(initial.checks,undefined);
      initial.checks??={kind:'draft',passed:false};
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

test('说明文件受阻不误报实测，已测、未测与真失败分开，不能用模型摘要替代节点判断',async t=>{
  for(const java of [false,true]){
    const {scope,job,r,run}=await fixture(t,java);
    const bytes=java?'class Main{}':'<html>交付</html>',name=r.prefix+(java?'/Main.java':'/定稿.html');
    const files=new Map([['pom.xml',hash('pom')],['Main.java',hash(bytes)]]);
    const {sourceDigest}=await import('../steer-engine-management/rd-java.mjs');
    let pass=false;
    const check=async()=>pass?{ok:true,summary:'已核验本轮',files}:
      {ok:false,summary:'实际运行错误',sourceDigest:sourceDigest(files)};
    scope.verification=await prepareChecks(scope,job,{drivers:{probeBrowser:ok,probeJava:ok,checkBrowser:check,checkJava:check}});
    await captureInputs(scope);
    await writeFile(join(scope.cwd,name),bytes);
    const result={outcome:'blocked',summary:'只是说明离线样例',files:[{name:'说明.txt',sha256:hash('说明')}]};
    validateChecks(scope,result,true);
    assert.equal(result.checks,undefined);
    result.files=[{name,sha256:hash(bytes)}];
    validateChecks(scope,result,true);
    assert.equal(result.checks.missing,true);
    assert.notEqual(result.checks.summary,result.summary);
    await assert.rejects(run(java?r.prefix:name));
    validateChecks(scope,result,true);
    assert.equal(result.checks.missing,undefined);
    assert.equal(result.checks.passed,false);
    assert.equal(result.checks.summary,'实际运行错误');
    pass=true;
    await run(java?r.prefix:name);
    validateChecks(scope,result,true);
    assert.equal(result.outcome,'blocked');
    assert.equal(result.checks.passed,true);
    assert.equal(result.checks.summary,'已核验本轮');
  }
});

test('老任务未开启自动返工仍显示真实迁移基准并传给隔离验收',async t=>{
  const {scope,job,r,run}=await fixture(t,true);
  await git(r,'commit','-m','base');
  r.before=r.migrationBase=await git(r,'rev-parse','HEAD');
  r.migrationFiles=['src/main/resources/steer-migration/V9__old.sql',
    'src/main/resources/steer-migration/V81__latest.sql','src/main/resources/db/migration/V2_7__base.sql'];
  let checked;
  const drivers={probeJava:ok,checkJava:async (dir,options)=>{
    checked=options.migrationRepo;
    return {ok:true,files:new Map([['pom.xml',hash('pom')]]),summary:'已核对'};
  }};
  scope.verification=await prepareChecks(scope,job,{drivers});
  assert.match(job.rule.prompt,/steer-migration 最高 V81.*db\/migration 最高 V2\.7/);
  assert.doesNotMatch(job.rule.prompt,/latest\.sql/);
  assert.equal(scope.repairAgent,undefined);
  await run(r.prefix);
  assert.equal(checked,r);
});

test('空闲时代码审查不能忽略失败，也不将预检就绪或其他版本当成本轮实测',async t=>{
  const {scope,job,r,run}=await fixture(t,true);
  Object.assign(scope.input.config,{key:32,stepType:'rd.review'});
  scope.input.codeReview=1;
  const files=new Map([['pom.xml',hash('pom')]]);
  const success={ok:true,files,summary:'本轮复测通过'};
  const drivers={probeJava:ok,checkJava:async()=>success};
  scope.verification=await prepareChecks(scope,job,{drivers});
  await captureInputs(scope);
  assert.match(job.rule.prompt,/环境就绪不代表实测通过/);
  const report={files:[{name:'review.txt',sha256:hash('报告')}],
    evidence:'{"gate":{"blockers":[]}}',checks:{kind:'java',passed:true}};
  validateChecks(scope,report,false);
  assert.equal(report.checks,undefined);
  await run(r.prefix);
  validateChecks(scope,report,false);
  assert.equal(report.checks.passed,true);
  drivers.checkJava=async()=>({ok:false,code:'TEST',summary:'断言失败',sourceDigest:sourceDigest(files)});
  await assert.rejects(run(r.prefix),e=>/断言失败/.test(e.stdout));
  assert.throws(()=>validateChecks(scope,report,false),/实测未通过。断言失败/);
  assert.equal(report.checks,undefined);
  const blocked={...report,evidence:'{"gate":{"blockers":["退回后端核查"],"ownerKeys":[8]}}'};
  validateChecks(scope,blocked,false);
  assert.equal(blocked.checks,undefined);
  drivers.checkJava=async()=>({...success,files:new Map([['pom.xml',hash('旧版本')]])});
  await assert.rejects(run(r.prefix),e=>/检出内容不一致/.test(e.stdout));
  assert.throws(()=>validateChecks(scope,report,false),/尚未完成实测/);
  drivers.checkJava=async()=>success;
  await run(r.prefix);
  validateChecks(scope,report,false);
  assert.equal(report.checks.summary,success.summary);
});

test('开发验收占用时，另一项代码审查按原件排队；不能凭报告直接通过',async t=>{
  const {scope,job,r,run}=await fixture(t,true);
  Object.assign(scope.input.config,{key:32,stepType:'rd.review'});
  const {withJavaSlot}=await import('../steer-engine-management/rd-java.mjs');
  let unlock,checks=0;
  const held=new Promise(resolve=>{unlock=resolve;});
  const slot=withJavaSlot(async()=>{await held;return {ok:true};},new AbortController().signal,10000);
  t.after(()=>unlock());
  const drivers={probeJava:ok,checkJava:async()=>{
    checks++;
    return {ok:true,files:new Map([['pom.xml',hash('pom')]]),summary:'隔离检查通过'};
  }};
  scope.verification=await prepareChecks(scope,job,{drivers});
  await captureInputs(scope);
  assert.equal(scope.verification.plan.deferred,true);
  const report={files:[],evidence:'{"gate":{"blockers":[]}}'};
  assert.throws(()=>validateChecks(scope,report,false),/尚未完成实测/);
  assert.doesNotThrow(()=>validateChecks(scope,{files:[],evidence:'{"gate":{"blockers":["阻断"]}}'},false));
  const result=run(r.prefix);
  await new Promise(done=>setTimeout(done,350));
  assert.equal(checks,0);
  unlock();await slot;await result;
  validateChecks(scope,report,false);
  assert.equal(checks,1);
  assert.equal(report.checks.passed,true);
});
