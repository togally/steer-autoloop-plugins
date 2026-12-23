import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,writeFileSync,mkdirSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execute,digest} from '../steer-engine-management/lab/lead.mjs';
import {checkBrowser} from '../steer-engine-management/lab/browser-check.mjs';
import {manifest} from '../steer-engine-management/lab/files.mjs';
import {randomUUID} from 'node:crypto';
import {LabWorker} from '../steer-engine-management/lab/worker.mjs';

const owner='协调岗',qa='场景岗',reviewer='复核岗',writer='交付岗',other='资料岗';
const catalog={roles:[[owner,'steer-lead-role'],[writer,'steer-web-role'],[other,'other'],[qa,'steer-qa-role'],
  [reviewer,'steer-review-role'],['测试工程师','old-qa'],['代码审查工程师','old-review']]
  .map(([name,promptKey])=>({name,promptKey,skills:[],prompt:'约定',promptVersion:'1'}))};
const entry='source/client/index.html';
const project={entry,delivery:'web',repositories:[{path:'source',targets:[{tool:'web',dir:'client'},{tool:'docs',dir:'spec'}]}]};
const review='工具核对\nLAB {"action":"review"}';
const jobs=(...roles)=>'办理中\nLAB '+JSON.stringify({action:'delegate',jobs:roles.map(role=>({role,goal:'落实本轮目标',write:true}))});
const scenarios=['A','B'].map(label=>({name:'用例'+label,steps:[{op:'click',target:'#btn'+label},{op:'text',target:'#out',value:'期待'+label}]}));
const cases='LAB '+JSON.stringify({cases:scenarios});
const ok={status:'pass',summary:'已通过'};
function run(t){
  const cwd=realpathSync.native(mkdtempSync(join(tmpdir(),'repair-fixture-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  for(const part of ['client','spec'])mkdirSync(join(cwd,'source',part),{recursive:true});
  const task={lead:owner,catalog,threads:{},project,scope:'rehearsal',status:'running',protocol:2,
    messages:[{role:'user',text:'制作工具',automated:true}],inputSeq:1,checks:0,version:0,agents:[],pending:[],files:[]};
  const calls=[];
  const go=(respond,opts={})=>execute({task,cwd,save(){},stream(){},control(){},signal:new AbortController().signal,
    verifyProject:async()=>ok,browser:async()=>ok,...opts,invoke:async args=>{
      const role=args.prompt.match(/^岗位 (\S+) /m)?.[1];
      const threadId=args.threadId??role;
      calls.push({role,threadId,readOnly:args.readOnly});
      args.onThread(threadId);
      const text=await respond(role,args);
      return {threadId,text};
    }});
  return {cwd,task,calls,go};
}

test('改名后的测试和审查岗位仍只读，按任务入口验证，故障交给真正写入的岗位并复测全部用例',async t=>{
  const {task,calls,cwd,go}=run(t);
  let writes=0,leads=0,checks=0,commits=0;
  await go((role,{readOnly,prompt,threadId})=>{
    if(role===owner)return leads++?review:jobs(writer,other);
    if(role===qa){assert.ok(readOnly);assert.match(prompt,/source\/client\/index\.html/);return cases;}
    if(role===other){writeFileSync(join(cwd,'source/spec/notes.html'),'资料');return '说明';}
    if(role===reviewer){assert.ok(readOnly);assert.equal(checks,2);return '已查证\nLAB PASS';}
    assert.equal(role,writer);
    if(writes++){
      assert.equal(threadId,writer);
      assert.match(prompt,/第 2 步缺失/);
    }
    writeFileSync(join(cwd,entry),String(writes));
    return '完成写入';
  },{verifyProject:async()=>{commits++;assert.equal(checks,2);return ok;},
    browser:async({entryName,cases})=>{
      assert.equal(entryName,entry);
      assert.deepEqual(cases,scenarios);
      return checks++?ok:{status:'fix',summary:'第 2 步缺失'};
    }});
  assert.deepEqual(calls.map(c=>c.role),[owner,qa,writer,other,owner,writer,reviewer]);
  assert.equal(commits,1);
  assert.equal(task.browser.entry,entry);
  assert.equal(task.browser.caseDigest,digest(scenarios));
  assert.equal(task.status,'review');
  assert.equal(task.repairs.length,1);
  const [row]=task.repairs;
  assert.equal(row.owner,writer);
  assert.deepEqual(row.events.map(e=>e.status),['detected','assigned','changed','retesting','passed']);
  assert.equal(task.proofs[row.events[0].sources[0].proof].status,'fix');
  assert.notEqual(row.events[0].digest,row.events.at(-1).digest);
  assert.equal(row.events.at(-1).digest,digest(task.files));
  assert.deepEqual(row.events.at(-1).proofs.map(index=>task.proofs[index].status),['pass','pass']);
  assert.equal(task.agents[row.events.at(-1).reviewer].name,reviewer);
  assert.doesNotMatch(JSON.stringify(task.repairs),/期待A|缺失|制作工具/);
});
test('已绑定的审查岗不能被委派写入，格式不符只补结论不误派开发',async t=>{
  const {calls,cwd,go}=run(t);
  let leads=0,answers=0;
  await go((role,{readOnly,threadId,prompt})=>{
    if(role===owner)return leads++?review:jobs(reviewer,qa,writer);
    if(role===qa){assert.ok(readOnly);return cases;}
    if(role===writer){writeFileSync(join(cwd,entry),'内容');return '完成';}
    assert.ok(readOnly);
    if(role===reviewer){
      if(!prompt.includes('独立读取真实文件'))return '只读核查';
      answers++;
      return '遗漏最终格式';
    }
    assert.equal(threadId,reviewer);
    assert.match(prompt,/上次未给出/);
    return '复核后通过\nLAB PASS';
  });
  assert.equal(answers,1);
  assert.equal(calls.filter(c=>!c.readOnly).length,1);
});
test('多端验证指向一个目标，按真实文件变更归属修复，未知归属保留给主岗',async t=>{
  const {task,cwd,go,calls}=run(t);
  task.project={delivery:'native',repositories:[{path:'source',targets:[{tool:'ios',dir:'client'},{tool:'java',dir:'spec'}]}]};
  let lead=0,runs=0,writes=0;
  await go((role,{prompt})=>{
    if(role===owner){
      if(!lead++)return jobs(writer,other);
      if(lead===3){assert.match(prompt,/需要两端核对/);return jobs(other);}
      return review;
    }
    if(role===qa)return '先验收';
    if(role===reviewer)return '通过\nLAB PASS';
    writeFileSync(join(cwd,role===writer?'source/client/a.txt':'source/spec/b.txt'),String(++writes));
    return '已有变更';
  },{verifyProject:async()=>[
    {status:'fix',summary:'校验异常',targets:['source/client']},
    {status:'fix',summary:'需要两端核对',targets:['source/client','source/spec']},
    ok][runs++]});
  assert.deepEqual(calls.map(c=>c.role),[owner,qa,writer,other,owner,writer,owner,other,owner,reviewer]);
  assert.deepEqual(task.repairs.map(r=>r.status),['failed','passed']);
  assert.equal(task.repairs[1].events[1].status,'escalated');
});
test('原责任岗和重新委派均未产生修改时停止重复实测，保留原证据',async t=>{
  const {task,cwd,go}=run(t);
  let leads=0,writes=0,checks=0;
  await assert.rejects(go(role=>{
    if(role===owner)return ++leads===2?review:jobs(writer);
    if(role===qa)return cases;
    assert.equal(role,writer);
    if(!writes++)writeFileSync(join(cwd,entry),'原始');
    return '已处理';
  },{browser:async()=>{
    checks++;
    return {status:'fix',summary:'第一条用例未通过'};
  }}),/连续两轮返工未产生变更/);
  assert.equal(checks,1);
  assert.equal(writes,3);
  assert.equal(task.repairs[0].status,'blocked');
  assert.equal(task.budget.blocked,true);
  assert.equal(task.reviewInput,undefined);
  assert.equal(task.batch,undefined);
});
test('真实变更后复审发现不同问题时请主岗汇总，额外复核仍然有界',async t=>{
  for(const success of [true,false]){
    const {task,cwd,go}=run(t);
    let reviews=0,assigned=0,writes=0;
    const respond=(role,{prompt})=>{
      if(role===owner){
        if(!writes)return jobs(writer);
        if([2,5].includes(reviews)&&writes===reviews){
          assert.match(prompt,/归纳历次失败/);
          assigned++;
          return jobs(writer);
        }
        return review;
      }
      if(role===qa)return cases;
      if(role===reviewer)return ++reviews===6&&success?'复测通过\nLAB PASS':'发现新问题'+reviews+'\nLAB FIX';
      writeFileSync(join(cwd,entry),String(++writes));
      return '已处理';
    };
    if(success)await go(respond);
    else await assert.rejects(go(respond),/连续检查/);
    assert.equal(assigned,2);
    assert.equal(reviews,6);
    assert.equal(task.status==='review',success);
    assert.equal(!!task.budget.blocked,!success);
  }
});
test('代理只允许续办一次旧版中止的隔离返工，不得审批、重启暂停任务或清空失败计数',async t=>{
  const {task,cwd}=run(t),worker=new LabWorker({home:cwd,notify(){}});
  task.id=randomUUID();task.requests={};task.status='failed';
  task.budget={input:1,count:5,attempts:{a:1,b:1,c:1,d:1,e:1},blocked:true};
  task.lastFailure={digest:digest([])};
  task.repairs=[1,2].map(round=>({round,input:1,status:round===2?'blocked':'failed',events:[{digest:String(round),sources:[{source:'review'}]}]}));
  worker.tasks.set(task.id,task);
  let launches=0;
  worker.launch=()=>{launches++};
  const send=(action='task.resume')=>worker.handle({id:randomUUID(),action,taskId:task.id,expires:Date.now()+15000,automated:true});
  await assert.rejects(send('task.approve'),/不能代替/);
  for(const status of ['review','paused','running']){
    task.status=status;await assert.rejects(send());
  }
  task.status='failed';
  task.messages[0].automated=false;await assert.rejects(send());
  task.messages[0].automated=true;
  task.budget.attempts.a=2;await assert.rejects(send());task.budget.attempts.a=1;
  await send();
  assert.equal(task.budget.count,5);
  assert.equal(task.inputSeq,1);
  assert.equal(task.repairs.at(-1).events[0].proxy,true);
  task.status='failed';task.budget.blocked=true;
  await assert.rejects(send());assert.equal(launches,1);
});
test('自动修复的回执中断后核对实际文件，续接原会话并用原场景复验',async t=>{
  const {task,cwd,go}=run(t);
  let leads=0,writes=0,checks=0;
  await go((role,{threadId,prompt})=>{
    if(role===owner)return leads++?review:jobs(writer);
    if(role===qa)return cases;
    if(role===reviewer)return '通过\nLAB PASS';
    if(++writes===1)writeFileSync(join(cwd,entry),'原始');
    if(writes===2){
      writeFileSync(join(cwd,entry),'完成');
      throw Error('Codex 进程已退出或连接中断');
    }
    if(writes===3){
      assert.equal(threadId,writer);
      assert.match(prompt,/先检查当前已有成果/);
    }
    return '已处理';
  },{browser:async({cases})=>{
    assert.deepEqual(cases,scenarios);
    return checks++?ok:{status:'fix',summary:'第一条用例未通过'};
  }});
  assert.equal(checks,2);
  assert.equal(writes,3);
  assert.equal(task.status,'review');
  const [row]=task.repairs;
  assert.deepEqual(row.events.map(e=>e.status),['detected','assigned','interrupted','changed','retesting','passed']);
  assert.equal(row.events[2].retry,true);
  assert.equal(row.events[2].digest,row.events[3].digest);
});
test('隔离浏览器汇总全部独立场景和屏宽的失败位置，不泄露输入或网页内容',{timeout:95000},async t=>{
  const {cwd}=run(t);
  writeFileSync(join(cwd,entry),'<button id=btnA>A</button><button id=btnB>B</button><div id=out>未选中</div>');
  writeFileSync(join(cwd,'source/spec/notes.html'),'<script>throw Error("不能使用文档")</script>');
  const r=await checkBrowser({cwd,files:manifest(cwd),cases:scenarios,entryName:entry});
  if(r.status==='skip')return t.skip(r.summary);
  assert.equal(r.status,'fix');
  assert.deepEqual(r.runs.map(({index,width,failedStep})=>[index,width,failedStep]),[[0,375,2],[1,375,2],[0,1280,2],[1,1280,2]]);
  assert.doesNotMatch(r.summary,/期待|未选中|不能使用文档/);
});
test('按钮误触另一项由真实浏览器发现，原岗修好后复测两个方向和两个屏宽',{timeout:95000},async t=>{
  const {cwd,go,task}=run(t);
  let leads=0,writes=0;
  await go(role=>{
    if(role===owner)return leads++?review:jobs(writer);
    if(role===qa)return cases;
    if(role===reviewer)return '复测完成\nLAB PASS';
    assert.equal(role,writer);
    const first=writes++===0;
    writeFileSync(join(cwd,entry),'<meta name="viewport" content="width=device-width"><button id=btnA>A</button><button id=btnB>B</button><p id=out>未选中</p>'+
      '<script>for(const b of document.querySelectorAll("button"))b.onclick=()=>document.querySelector("#out").textContent="期待"+'+
      (first?'(b.textContent==="A"?"B":"A")':'b.textContent')+'</script>');
    return '已写入';
  },{browser:checkBrowser});
  assert.equal(task.status,'review');
  assert.equal(writes,2);
  assert.equal(task.repairs[0].owner,writer);
  assert.deepEqual(task.proofs.filter(p=>p.key==='browser').map(p=>p.runs.map(r=>r.status)),
    [Array(4).fill('fix'),Array(4).fill('pass')]);
});
test('同步冲突仍覆盖新版本时先回原岗，原输入和冲突证据必须留给复测',async t=>{
  const {cwd,go,task}=run(t);
  task.project={delivery:'native',repositories:[{path:'source',targets:[{tool:'ios',dir:'client'},{tool:'java',dir:'spec'}]}]};
  let leads=0,writes=0;
  const file=join(cwd,'source/spec/rule.json');
  await go((role,{prompt})=>{
    if(role===owner)return leads++?review:jobs(writer);
    if(role===qa)return '过期写入需保留新版本';
    if(role===reviewer)return '复测完成\nLAB PASS';
    assert.equal(role,writer);
    if(writes++)assert.match(prompt,/过期写覆盖/);
    writeFileSync(file,JSON.stringify({checkVersion:writes>1}));
    return '交付';
  },{verifyProject:async()=>{
    const current={version:2,value:'新'},late={version:1,value:'旧'};
    const saved=JSON.parse(readFileSync(file,'utf8')).checkVersion&&late.version!==current.version?current:late;
    return saved===current?ok:{status:'fix',targets:['source/spec'],summary:'过期写覆盖新版本'};
  }});
  assert.equal(writes,2);
  assert.equal(task.status,'review');
  assert.equal(task.repairs[0].owner,writer);
  assert.equal(task.repairs[0].status,'passed');
  assert.deepEqual(task.proofs.map(p=>p.status),['fix','pass']);
});

test('受信检查方案调整后，原单允许操作人按同一成果复测一次，仍须独立复审',async t=>{
  const {task,cwd,go}=run(t);
  task.id=randomUUID();task.status='failed';task.requests={};
  task.project={delivery:'native',repositories:[{path:'source',tool:'ios'}]};
  const worker=new LabWorker({home:cwd,notify(){}});
  worker.cwd=()=>cwd;worker.save=()=>{};worker.launch=()=>{};
  worker.tasks.set(task.id,task);
  writeFileSync(join(cwd,entry),'候选');
  task.files=manifest(cwd);
  const hash=digest(task.files);
  task.lastFailure={input:1,digest:hash,agentCount:0};
  task.verification={input:1,digest:hash,status:'fix',proof:0,touch:{planDigest:'v1'}};
  task.proofs=[task.verification];
  task.agents.push({input:1,status:'done',kind:'job',name:writer});
  task.budget={input:1,count:1,attempts:{a:1}};
  let plan='v1',checks=0,reviews=0;
  const verifyProject=Object.assign(async()=>{checks++;return ok;},{retryPlan:()=>plan});
  worker.verifyProject=verifyProject;
  const resume=(automated=false)=>worker.handle({action:'task.resume',taskId:task.id,id:randomUUID(),expires:Date.now()+10000,automated});
  await resume();assert.equal(task.planRetry,undefined);
  task.status='failed';plan='v2';
  await assert.rejects(resume(true));
  await resume();
  assert.equal(task.planRetry.plan,'v2');
  await go(role=>{
    if(role===qa)return '检查交互';
    assert.equal(role,reviewer);reviews++;
    return '复测完成\nLAB PASS';
  },{verifyProject});
  assert.equal(task.status,'review');assert.equal(checks,1);assert.equal(reviews,1);
  assert.equal(task.proofs[0].status,'fix');
  assert.equal(task.budget.count,1);assert.equal(task.inputSeq,1);
  task.status='failed';task.verification=task.proofs[0];plan='v3';
  await resume();assert.equal(task.planRetry.plan,'v2');
});
