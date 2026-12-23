import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,existsSync,lstatSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setImmediate as nextTick,setTimeout as delay} from 'node:timers/promises';
import {trustedPath} from '../steer-engine-management/private-path.mjs';
import {startLab} from '../steer-engine-management/lab/main.mjs';
import {LabWorker} from '../steer-engine-management/lab/worker.mjs';

const opts={timeout:45000};
const lead='项目经理',dev='后端工程师',qa='代码审查工程师';
const privateText='lab-internal-only',token='Bearer labFixture1234567890';
const answer=(text,plan)=>text+'\nLAB '+JSON.stringify({action:plan});
const delegate='请实现并自测。\nLAB '+JSON.stringify({action:'delegate',jobs:[{role:dev,goal:'按最新意见修正交付文件',write:true}]});

function catalog(revision){
  return {revision,source:'fixture',roles:[lead,dev,qa].map(name=>({
    name,promptKey:'fixture',promptVersion:'p-'+revision,prompt:privateText+'-prompt-'+revision,
    skills:[{name:'本地验证',version:'s-'+revision,body:privateText+'-skill-'+revision}]
  }))};
}
function temporaryHome(t){
  const home=realpathSync.native(mkdtempSync(join(tmpdir(),'Lab 链路 ')));
  if(process.platform==='win32'&&!trustedPath(home,lstatSync(home))){
    rmSync(home,{recursive:true,force:true});
    t.skip('当前 Windows 临时目录 ACL 不符合 Worker 私有目录要求');
    return;
  }
  return home;
}

// 两个替身分别位于岗位目录和模型边界。页面、MQTT、派工、文件校验和持久化均走实际实现。
async function lab(t,respond,settings){
  const home=temporaryHome(t);
  if(!home)return;
  if(settings)writeFileSync(join(home,'project.json'),JSON.stringify(settings),{mode:0o600});
  let app,revision='r1';
  const calls=[];
  const invoke=async options=>{
    const {prompt,threadId,onThread,readOnly,cwd}=options;
    const role=prompt.match(/^岗位 (\S+) /m)?.[1];
    const id=threadId??'test-thread-'+randomUUID();
    calls.push({role,threadId,id,readOnly,cwd,prompt});
    onThread(id);
    const text=await respond({...options,role,turn:calls.length});
    return {threadId:id,text};
  };
  async function boot(){
    app=await startLab({home,env:{},invoke,readCatalog:async()=>catalog(revision)});
    assert.match(app.url,/^http:\/\/127\.0\.0\.1:\d+$/);
  }
  t.after(async()=>{
    try{await app?.close();}
    finally{rmSync(home,{recursive:true,force:true,maxRetries:3});}
  });
  await boot();
  async function request(path,body,rejection){
    const response=await fetch(app.url+'/api/'+path,{signal:AbortSignal.timeout(10000),redirect:'error',
      ...(body?{method:'POST',headers:{Origin:app.url,'X-Lab-Request':'1','Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
    const raw=await response.text();
    assert.ok(!raw.includes(privateText)&&!raw.includes(token)&&!raw.includes('test-thread-'),'HTTP 响应泄露内部输入');
    if(rejection){
      assert.equal(response.status,400,raw);
      const result=JSON.parse(raw);
      assert.deepEqual(Object.keys(result),['error']);
      assert.match(result.error,rejection);
      return;
    }
    assert.equal(response.status,200,raw);
    return path.startsWith('file?')?raw:JSON.parse(raw);
  }
  const state=()=>request('state');
  const send=(action,fields={},rejection)=>request('command',{action,...fields},rejection);
  const file=(taskId,name,rejection)=>request('file?'+new URLSearchParams({taskId,name}),null,rejection);
  async function until(taskId,status,predicate=()=>true){
    let last;
    for(const end=Date.now()+10000;Date.now()<end;await delay(35)){
      last=(await state()).tasks.find(task=>task.id===taskId);
      if(last?.status===status&&predicate(last))return last;
      if(last?.status==='failed'&&status!=='failed')break;
    }
    assert.fail('未收到 '+status+'，最近状态 '+last?.status+'，'+(last?.error||last?.phase));
  }
  const initial=await state();
  assert.equal(initial.connected,true);
  assert.equal(initial.worker.online,true);
  assert.equal(initial.worker.mode,'fixture');
  return {state,send,file,until,calls,setRevision:value=>{revision=value;},
    restart:async()=>{await app.close();await boot();}};
}

test('HTTP 经 MQTT 派工，QA 退回后自动修正，两次驳回沿用线程，过期审批与篡改成果均被拒绝',opts,async t=>{
  const name='交付结果.txt',draft='未完成',missing='缺少验收项';
  const contents=['第一行','第一行\n第二行','第一行\n第二行\n第三行'];
  const run=await lab(t,({role,cwd,prompt})=>{
    if(prompt.includes('新任务核对角色'))return answer('确认本次目标。','ask');
    const path=join(cwd,name),actual=existsSync(path)?readFileSync(path,'utf8'):null;
    const expected=contents[prompt.includes('增加第三行')?2:prompt.includes('增加第二行')?1:0];
    if(role===lead){
      if(actual===null||(actual===draft?prompt.includes(missing):actual!==expected))return delegate;
      return answer('已提交独立检查。','review');
    }
    if(role===dev){
      writeFileSync(path,actual===null?draft:expected);
      writeFileSync(join(cwd,'.env'),privateText);
      writeFileSync(join(cwd,'受限.txt'),token);
      return '已更新交付文件。';
    }
    if(role===qa)return actual===expected?'内容一致。\nLAB PASS':missing+'\nLAB FIX';
    throw Error('未预期的岗位');
  });
  if(!run)return;
  const {send,state,until,file,calls}=run;
  const {taskId}=await send('task.start',{text:'请创建交付文件 '+token});
  const first=await until(taskId,'review');
  assert.equal(first.version,1);
  assert.equal(first.revision,'r1');
  assert.ok(first.title.includes('[已隐藏]'));
  assert.deepEqual(first.agents.map(a=>[a.name,a.status]),[[dev,'done'],[qa,'failed'],[dev,'done'],[qa,'done']]);
  assert.match(calls.filter(c=>c.role===dev)[1].prompt,/缺少验收项/);
  assert.equal(await file(taskId,name),contents[0]);
  assert.ok(first.files.every(f=>f.name!=='.env'&&!('digest' in f)));
  assert.ok(!('threads' in first)&&!('catalog' in first)&&!('requests' in first));
  await file(taskId,'.env',/无此可预览文件/);
  await file(taskId,'受限.txt',/不允许直接预览/);
  await send('task.message',{taskId,text:'此时不应改动'},/任务已变化/);

  run.setRevision('r2');
  await send('catalog.refresh');
  assert.equal((await state()).catalog.roles[0].promptVersion,'p-r2');
  await send('task.reject',{taskId,text:'增加第二行',version:1});
  const second=await until(taskId,'review',task=>task.version===2);
  assert.equal(second.revision,'r1');
  assert.equal(await file(taskId,name),contents[1]);
  await send('task.approve',{taskId,version:1},/过期/);
  await send('task.reject',{taskId,version:1,text:'不应写入的旧意见'},/过期/);
  const stillReview=await until(taskId,'review');
  assert.equal(stillReview.version,2);
  assert.deepEqual(stillReview.messages,second.messages);

  // 模拟送审后文件被替换，保持字节数相同。页面读文件与审批都要再次核实内容。
  const path=join(calls.find(c=>c.role===dev).cwd,name);
  writeFileSync(path,contents[1].replace('二','坏'));
  await file(taskId,name,/成果内容已变化/);
  await send('task.approve',{taskId,version:2},/成果已变化/);
  assert.equal((await until(taskId,'review')).version,2);
  await send('task.reject',{taskId,version:2,text:'修复异常并增加第三行'});
  const third=await until(taskId,'review',task=>task.version===3);
  assert.equal(await file(taskId,name),contents[2]);
  assert.ok(third.agents.every(a=>a.promptVersion==='p-r1'&&a.skills[0].version==='s-r1'));
  assert.ok(third.messages.every(m=>!m.text.includes('不应写入的旧意见')));
  assert.deepEqual(third.messages.filter(m=>m.role==='user').slice(1).map(m=>m.text),['增加第二行','修复异常并增加第三行']);
  for(const call of calls){
    assert.equal(call.readOnly,call.role!==dev);
    assert.ok(call.prompt.includes(privateText+'-prompt-r1')&&call.prompt.includes(privateText+'-skill-r1'));
  }
  for(const role of [lead,dev]){
    const sessions=calls.filter(c=>c.role===role);
    assert.equal(sessions[0].threadId,undefined);
    assert.ok(sessions.slice(1).every(c=>c.threadId===sessions[0].id));
  }
  const checks=calls.filter(c=>c.role===qa);
  assert.equal(checks.length,4);
  assert.ok(checks.every(c=>!c.threadId));
  assert.equal(new Set(checks.map(c=>c.id)).size,4);
  await send('task.approve',{taskId,version:3});
  await until(taskId,'done');
  const fresh=await send('task.start',{text:'新任务核对角色'});
  assert.equal((await until(fresh.taskId,'waiting')).revision,'r2');
  assert.ok(calls.at(-1).prompt.includes(privateText+'-skill-r2'));
  assert.equal(calls.at(-1).threadId,undefined);
});

test('暂停后重启，原线程收到实时补充，丢弃过期决策，等用户答复后继续',opts,async t=>{
  const steered=[];
  const run=await lab(t,async({turn,signal,onControl,onDelta})=>{
    if(turn===1){
      onDelta('第一轮执行中');
      await delay(30000,null,{signal});
      throw Error('等待暂停超时');
    }
    if(turn===2){
      const received=Promise.withResolvers();
      onControl({steer:async text=>{steered.push(text);received.resolve();}});
      onDelta('恢复后处理');onDelta('中\nLAB {"action":"ask"}');
      const abort=()=>received.reject(signal.reason);
      signal.addEventListener('abort',abort,{once:true});
      try{await received.promise;}
      finally{signal.removeEventListener('abort',abort);}
      return answer('不应显示的过期决策。','ask');
    }
    if(turn===3)return answer('已收到补充，是否保留原顺序？','ask');
    if(turn===4)throw Error('fault '+privateText);
    return answer('已按原顺序整理。','ask');
  });
  if(!run)return;
  const {send,until,calls}=run;
  const {taskId}=await send('task.start',{text:'整理示例'});
  await until(taskId,'running',task=>task.partial==='第一轮执行中');
  await send('task.pause',{taskId});
  await until(taskId,'paused');
  run.setRevision('r2');
  await run.restart();
  const paused=await until(taskId,'paused');
  assert.equal(paused.revision,'r1');
  assert.equal(calls.length,1);
  await send('task.resume',{taskId});
  await until(taskId,'running',task=>task.partial==='恢复后处理中');
  await send('task.message',{taskId,text:'请加上目录'});
  const waiting=await until(taskId,'waiting');
  assert.deepEqual(steered,['请加上目录']);
  assert.ok(calls[2].prompt.includes('请加上目录'));
  assert.equal(waiting.partial,'');
  assert.ok(!waiting.messages.some(m=>m.text.includes('过期决策')));
  assert.equal(waiting.messages.filter(m=>m.text==='请加上目录').length,1);
  await send('task.message',{taskId,text:'保留原顺序'});
  const failed=await until(taskId,'failed');
  assert.ok(failed.error);
  await send('task.resume',{taskId});
  const resumed=await until(taskId,'waiting');
  assert.equal(resumed.messages.at(-1).text,'已按原顺序整理。');
  assert.equal(resumed.error,undefined);
  assert.ok(calls.at(-1).prompt.includes('保留原顺序'));
  assert.equal(calls.length,5);
  assert.ok(calls.slice(1).every(c=>c.threadId===calls[0].id&&c.prompt.includes(privateText+'-skill-r1')));
  await send('task.cancel',{taskId});
  await until(taskId,'cancelled');
});

// 网关为每次 HTTP 请求分配新编号。在实际 MQTT 消费端的入口重放相同编号，不开放外部指定编号的通道。
test('Worker 对同一指令重复投递只执行一次，重启仍按收据去重',opts,async t=>{
  const home=temporaryHome(t);
  if(!home)return;
  let calls=0,worker;
  const options={home,readCatalog:async()=>catalog('r1'),notify(){},invoke:async()=>{
    calls++;
    return {threadId:'fixture-thread',text:answer('请确认。','ask')};
  }};
  t.after(async()=>{
    try{await worker?.close();}
    finally{rmSync(home,{recursive:true,force:true,maxRetries:3});}
  });
  worker=new LabWorker(options);
  await worker.init();
  const message={id:randomUUID(),action:'task.start',text:'只运行一次',expires:Date.now()+60000};
  const ack=await worker.handle(message);
  assert.deepEqual(await worker.handle(message),ack);
  await nextTick();
  assert.equal(worker.snapshot().tasks[0].status,'waiting');
  await worker.close();
  worker=new LabWorker(options);
  await worker.init();
  assert.deepEqual(await worker.handle(message),ack);
  await assert.rejects(worker.handle({...message,text:'更换内容'}),/重复指令内容不一致/);
  await assert.rejects(worker.handle({...message,expires:0}),/指令已过期/);
  assert.equal(worker.snapshot().tasks.length,1);
  assert.equal(calls,1);
});

test('模型调用独立计时，已结束调用的计时器不打断返工，整轮超时仍生效',opts,async t=>{
  const budgets=[],native=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',ms=>{
    if(ms!==20*60000&&ms!==60*60000)return native(ms);
    const clock=new AbortController();
    budgets.push({ms,clock});
    return clock.signal;
  });
  let observed=false;
  const app=await lab(t,({turn,signal})=>{
    if(turn===1)return delegate;
    assert.equal(turn,2);
    budgets[1].clock.abort();
    assert.equal(signal.aborted,false);
    budgets[0].clock.abort();
    assert.equal(signal.aborted,true);
    observed=true;
    signal.throwIfAborted();
  });
  if(!app)return;
  const {taskId}=await app.send('task.start',{text:'检验时限'});
  const task=await app.until(taskId,'failed');
  assert.deepEqual(budgets.map(b=>b.ms),[60,20,20].map(n=>n*60000));
  assert.ok(observed);
  assert.equal(task.error,'本轮已超时');
});

test('分仓单从网页经 MQTT 到真实 Git、Java 编译与断言，自动返工后才能审核',{...opts,skip:process.platform!=='darwin'},async t=>{
  let mainCalls=0,writes=0,reviewed=0;
  const labApp=await lab(t,({role,cwd,prompt})=>{
    if(prompt.startsWith('独立核对立项方案'))return JSON.stringify({verdict:'pass',reason:'计划符合本单要求'});
    if(!role)return JSON.stringify({basis:{reason:'本地书架和说明',skills:[]},repositories:[
      {path:'shelf',targets:[{tool:'java',dir:'.'}],branch:'develop',purpose:'索引'},
      {path:'shelf-guide',targets:[{tool:'docs',dir:'.'}],branch:'develop',purpose:'说明'}],checklist:['查询时可找到两项']});
    if(role===lead){
      assert.match(prompt,/"verified":\["shelf","shelf-guide"\]/);
      return mainCalls++?answer('送审','review'):delegate;
    }
    if(role===qa){
      if(prompt.includes('独立读取真实文件')){reviewed++;return '已核对\nLAB PASS';}
      return '预期包含两项';
    }
    assert.equal(role,dev);
    const main=join(cwd,'shelf/src/main/java'),testdir=join(cwd,'shelf/src/test/java'),docs=join(cwd,'shelf-guide/doc');
    for(const p of [main,testdir,docs])mkdirSync(p,{recursive:true});
    writes++;
    writeFileSync(join(main,'Shelf.java'),'public class Shelf { public static int count(){return '+writes+';} }');
    writeFileSync(join(testdir,'SmokeTest.java'),'public class SmokeTest {public static void main(String[] args){assert Shelf.count()==2;}}');
    writeFileSync(join(docs,'readme.md'),'书架的条目可以按索引查询，空书架不产生默认书目，测试样例包含两项。');
    return '完成修改';
  },{version:1,instructions:'本地测试'});
  if(!labApp)return;
  assert.equal((await labApp.state()).projectEnabled,true);
  await labApp.send('task.start',{text:'拒绝正式派单',scope:'formal'},/接单方式/);
  const {taskId}=await labApp.send('task.start',{text:'书架工具',scope:'rehearsal'});
  const candidate=await labApp.until(taskId,'review');
  assert.equal(candidate.verification.status,'pass');
  assert.match(candidate.verification.summary,/shelf@[0-9a-f]{10}/);
  assert.equal(writes,2);
  assert.equal(reviewed,1);
});
