import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {LabWorker} from '../steer-engine-management/lab/worker.mjs';

const lead='项目经理',dev='客户端工程师',docs='产品经理',review='代码审查工程师',qa='测试工程师';
const roleList=[lead,dev,docs,review,qa];
const catalog={source:'fixture',revision:'rules1',roles:roleList.map(name=>({
  name,prompt:'遵守目录约束',promptVersion:'prompt1',skills:[{name:'实验',version:'v2',body:'按本轮需求执行'}]
}))};
const parts=['library-client','library-docs'];
const project={mode:'本地演练',revision:'v2',layout:'multirepo',parts,delivery:'native',
  repositories:parts.map((path,i)=>({kind:i?'docs':'code',path,branch:'develop',head:null})),
  instructions:'遵循既有组件',context:'书房场景',rules:['保留旧目录'],checklist:['刷新后可见']};
const plan=(...roles)=>'开始处理\nLAB '+JSON.stringify({action:'delegate',jobs:roles.map(role=>({role,goal:'按意见修改',write:true}))});
const ready='操作完成\nLAB {"action":"review"}';
const success={status:'pass',summary:'已通过工具验证'};
const command=(action,data={})=>({id:randomUUID(),action,expires:Date.now()+60000,...data});
async function lab(t,respond,options={}){
  const home=realpathSync.native(mkdtempSync(join(tmpdir(),'lab-v2-')));
  let worker;
  const calls=[];
  async function reboot(){
    await worker?.close();
    worker=new LabWorker({home,notify(){},mode:'fixture',readCatalog:async()=>catalog,
      prepareProject:async({cwd})=>{
        for(const path of parts)mkdirSync(join(cwd,path),{recursive:true});
        return project;
      },
      verifyProject:async()=>success,...options,
      invoke:async args=>{
        const role=args.prompt.match(/^岗位 (\S+) /m)?.[1];
        const threadId=args.threadId||randomUUID();
        args.onThread(threadId);
        const call={...args,role,id:threadId};
        calls.push(call);
        const text=await respond(call);
        return {threadId,text};
      }
    });
    await worker.init();
  }
  t.after(async()=>{await worker.close();rmSync(home,{recursive:true,force:true});});
  await reboot();
  const send=async msg=>{
    const {taskId}=await worker.handle(msg);
    await worker.active.get(taskId)?.done;
    return worker.tasks.get(taskId);
  };
  return {send,calls,reboot,worker:()=>worker};
}
const start=()=>command('task.start',{scope:'rehearsal',text:'想把书分门别类，别丢标签。',automated:true});

test('独立 Worker 拒绝正式接入，演练缺能力也不会静默降级为本地试验',async t=>{
  const app=await lab(t,()=>ready,{verifyProject:undefined});
  for(const scope of ['formal','rehearsal']){
    const task=await app.send({...start(),scope});
    assert.equal(task.status,'failed');
    assert.match(task.error,/正式|缺少/);
    assert.equal(task.phase,'待接入');
  }
  assert.equal(app.calls.length,0);
});

test('多仓预期先于开发，工具失败返回原岗位，文档原型不当网页审，重启后保留原始输入',async t=>{
  let leadCalls=0,checks=0;
  const app=await lab(t,({role,prompt,readOnly,cwd})=>{
    assert.match(prompt,/遵循既有组件.*书房场景.*刷新后可见/);
    assert.match(prompt,/模拟意见.*别丢标签/);
    if(role===lead)return ++leadCalls%2?plan(docs,dev):ready;
    if(role===qa){assert.ok(readOnly);return '升级前后的标签必须一致';}
    if(role===review){
      assert.ok(readOnly);
      assert.match(prompt,/已通过工具验证/);
      assert.match(prompt,/本轮执行事实以 currentProof 为准/);
      assert.doesNotMatch(prompt,/"latestFailure":/);
      assert.match(prompt,/"key":"verification","status":"pass"/);
      return '已核验\nLAB PASS';
    }
    assert.equal(readOnly,false);
    assert.match(prompt,/升级前后的标签必须一致/);
    if(role===docs){
      writeFileSync(join(cwd,parts[1],'old.html'),'<script>throw Error()</script>');
      return '保留历史原型';
    }
    assert.match(prompt,/保留历史原型/);
    writeFileSync(join(cwd,parts[0],'book.txt'),String(checks));
    return '已实现';
  },{verifyProject:async({task,files})=>{
    assert.equal(task.acceptance.input,task.inputSeq);
    assert.equal(files.length,2);
    return ++checks===1?{status:'fix',role:dev,summary:'升级后标签丢失'}:success;
  }});
  const msg=start();
  const first=await app.send(msg);
  assert.equal(first.status,'review',first.error);
  assert.equal(first.browser,undefined);
  assert.deepEqual(app.calls.map(x=>x.role),[lead,qa,docs,dev,lead,dev,review]);
  assert.match(app.calls[5].prompt,/升级后标签丢失/);
  assert.equal(app.calls[5].threadId,app.calls[3].id);
  assert.equal(checks,2);
  await app.reboot();
  await app.send(msg);
  assert.equal(app.calls.length,7);
  const second=await app.send(command('task.reject',{taskId:first.id,version:1,text:'要保留日期'}));
  assert.equal(second.status,'review',second.error);
  assert.equal(second.version,2);
  assert.ok(app.calls.slice(7).every(c=>c.prompt.includes('要保留日期')));
  assert.equal(second.proofs.length,3);
  assert.equal(second.verification.input,2);
  assert.equal(second.browser,undefined);
  const snapshot=app.worker().snapshot().tasks[0];
  assert.equal(snapshot.scope,'rehearsal');
  assert.equal(snapshot.verification.status,'pass');
  assert.ok(!JSON.stringify(snapshot.project).includes('书房场景'));
});

test('瞬断重试沿用同一写入会话，保留半成品，不重复已完成岗位',async t=>{
  let leads=0,writes=0;
  const app=await lab(t,({role,cwd,prompt})=>{
    if(role===lead)return ++leads===1?plan(docs,dev):ready;
    if(role===docs)return '资料准备完成';
    if(role===qa)return '应保留原有订单';
    if(role===review)return '检查通过\nLAB PASS';
    const file=join(cwd,parts[0],'data.txt');
    if(!writes++){
      writeFileSync(file,'部分成果');
      throw Error('Codex 进程已退出或连接中断');
    }
    assert.match(prompt,/上轮回执中断/);
    assert.equal(readFileSync(file,'utf8'),'部分成果');
    return '已补齐';
  });
  const task=await app.send(start());
  assert.equal(task.status,'review',task.error);
  assert.equal(task.timing.retries,1);
  assert.equal(app.calls.filter(c=>c.role===docs).length,1);
  assert.equal(app.calls[3].id,app.calls[4].threadId);
});

test('自动返工中断留有半成品时由主 Agent 续办，不能从写入直接跳到复审',async t=>{
  let leads=0,writes=0,checks=0;
  const app=await lab(t,({role,cwd,prompt})=>{
    if(role===lead){
      ++leads;
      if(leads===3)assert.match(prompt,/未完成委派.*客户端工程师/);
      return leads%2?plan(dev):ready;
    }
    if(role===qa)return '保留数据';
    if(role===review)return '已核实\nLAB PASS';
    writeFileSync(join(cwd,parts[0],'record.txt'),String(++writes));
    if(writes===2)throw Error('执行中断');
    return '已更新';
  },{verifyProject:async()=>++checks===1?{status:'fix',summary:'少一项',role:dev}:success});
  let task=await app.send(start());
  assert.equal(task.status,'failed');
  assert.equal(writes,2);
  await app.reboot();
  task=await app.send(command('task.resume',{taskId:task.id}));
  assert.equal(task.status,'review',task.error);
  assert.equal(writes,3);
  assert.equal(leads,4);
  assert.equal(checks,2);
});

test('进程重启仅继续失败岗位，工具缺失不送审，原单恢复后须重新实测',async t=>{
  let leads=0,failed=false,checks=0;
  const app=await lab(t,({role,cwd})=>{
    if(role===lead)return ++leads===1?plan(docs,dev):ready;
    if(role===docs){writeFileSync(join(cwd,parts[1],'note.txt'),'完成');return '资料已交付';}
    if(role===qa)return '保留原有数值';
    if(role===review)return '工具证据已核实\nLAB PASS';
    if(!failed){failed=true;throw Error('环境暂不可用');}
    return '补齐';
  },{verifyProject:async()=>++checks===1?{status:'skip',summary:'工具不可用'}:success});
  let task=await app.send(start());
  assert.equal(task.status,'failed');
  assert.equal(task.batch.next,1);
  await app.reboot();
  const resume=()=>app.send(command('task.resume',{taskId:task.id}));
  task=await resume();
  assert.equal(task.status,'failed');
  assert.equal(task.verification.status,'skip');
  assert.equal(task.version,0);
  await app.reboot();
  task=await resume();
  assert.equal(task.status,'review',task.error);
  assert.equal(task.timing.resumes,2);
  assert.equal(checks,2);
  assert.deepEqual(app.calls.map(x=>x.role),[lead,qa,docs,dev,dev,lead,review]);
});

test('跨端审查无明确归属先交主 Agent，不能派给唯一写入者',async t=>{
  let leads=0,reviews=0;
  const app=await lab(t,({role,cwd,prompt})=>{
    if(role===lead){
      if(++leads===1)return plan(dev);
      if(leads===3){assert.match(prompt,/另一端缺少修复/);return plan(docs);}
      return ready;
    }
    if(role===qa)return '检查多端';
    if(role===review)return reviews++?'已修复\nLAB PASS':'另一端缺少修复\nLAB FIX';
    writeFileSync(join(cwd,parts[0],role+'.txt'),'已更改');
    return '确认改动';
  },{prepareProject:async({cwd})=>{
    for(const p of parts)mkdirSync(join(cwd,p),{recursive:true});
    return {...project,repositories:[...project.repositories,{kind:'code',path:'other-api'}]};
  }});
  const task=await app.send(start());
  assert.equal(task.status,'review',task.error);
  assert.deepEqual(app.calls.map(c=>c.role),[lead,qa,dev,lead,review,lead,docs,lead,review]);
});

test('收到没有修改的返工回执时重派，不能重新验证原样文件',async t=>{
  let leads=0,checks=0,writes=0;
  const app=await lab(t,({role,cwd,prompt})=>{
    if(role===lead){
      if(++leads===1)return plan(dev);
      if(leads===3){assert.match(prompt,/返工后没有文件变化/);return plan(docs);}
      return ready;
    }
    if(role===qa)return '保留记录';
    if(role===review)return '检查通过\nLAB PASS';
    if(role===dev&&writes++)return '未改动';
    writeFileSync(join(cwd,parts[0],'data.txt'),role);
    return '已保存';
  },{verifyProject:async({cwd})=>{
    if(!checks++)return {status:'fix',role:dev,summary:'有一处问题'};
    assert.equal(readFileSync(join(cwd,parts[0],'data.txt'),'utf8'),docs);
    return success;
  }});
  const task=await app.send(start());
  assert.equal(task.status,'review',task.error);
  assert.equal(checks,2);
});

test('消耗同一失败预算后停在原任务，未通过工具不会进入独立复查',async t=>{
  let writes=0,leadTurns=0;
  const app=await lab(t,({role,cwd})=>{
    if(role===lead)return ++leadTurns===1?plan(dev):ready;
    if(role===qa)return '应保留旧数据';
    if(role===dev){writeFileSync(join(cwd,parts[0],'draft.txt'),String(++writes));return '本轮已修改';}
    return '检查通过\nLAB PASS';
  },{verifyProject:async()=>({status:'fix',summary:'相同错误未排除'})});
  const task=await app.send(start());
  assert.equal(task.status,'failed');
  assert.equal(task.version,0);
  assert.equal(task.budget.blocked,true);
  assert.equal(task.proofs.length,3);
  assert.ok(!app.calls.some(c=>c.role===review));
  assert.equal(writes,2);
  assert.equal(task.lastFailure.summary,'相同错误未排除');
});

test('超过十六次对话仍保留用户原约束和模拟来源，立项线程由主 Agent 继续',async t=>{
  let count=0;
  const app=await lab(t,({role,prompt,threadId})=>{
    if(!role)return '准备完成';
    assert.equal(role,lead);
    assert.match(prompt,/模拟意见.*别丢标签/);
    if(count>1)assert.match(prompt,/用户原话.*我的书架/);
    count++;
    assert.ok(threadId);
    return '已记录意见\nLAB {"action":"ask"}';
  },{prepareProject:async({task,cwd,invoke})=>{
    if(!task.threads.lead){
      const result=await invoke({cwd,readOnly:true,prompt:'独立规划',onThread:id=>{task.threads.lead=id;}});
      assert.equal(result.threadId,task.threads.lead);
    }
    return project;
  }});
  let task=await app.send(start());
  for(let i=0;i<18;i++)task=await app.send(command('task.message',{taskId:task.id,text:i?'意见 '+i:'我的书架'}));
  assert.equal(task.status,'waiting',task.error);
  assert.equal(count,19);
  assert.ok(app.calls.every(c=>c.id===app.calls[0].id));
});

test('执行中补充意见只通知旧岗位收尾，新意见由主 Agent 消化后再派工',async t=>{
  const started=Promise.withResolvers(),stopped=Promise.withResolvers();
  const app=await lab(t,async({role,prompt,onControl})=>{
    if(role===lead){
      if(!prompt.includes('不要分类'))return plan(dev);
      assert.match(prompt,/已留下草稿/);
      return '再核对一项\nLAB {"action":"ask"}';
    }
    if(role===qa)return '检查书架';
    assert.equal(role,dev);
    onControl({steer:async msg=>stopped.resolve(msg)});
    started.resolve();
    return '已留下草稿';
  });
  const msg=start();
  // 保持写入会话直到收到交接信号。
  const worker=app.worker(),original=worker.invoke;
  worker.invoke=async args=>{
    const out=await original(args);
    if(!args.readOnly)await stopped.promise;
    return out;
  };
  const receipt=await worker.handle(msg);
  await started.promise;
  await worker.handle(command('task.message',{taskId:receipt.taskId,text:'不要分类'}));
  const signal=await stopped.promise;
  assert.doesNotMatch(signal,/不要分类/);
  assert.match(signal,/交还主 Agent/);
  await worker.active.get(receipt.taskId)?.done;
  assert.equal(worker.tasks.get(receipt.taskId).status,'waiting');
});

test('跨仓交接检查失败先在原岗位返工，未复验通过时不启动下一岗',async t=>{
  const events=[];
  let plans=0,edits=0,checks=0;
  const verifyProject=async({handoff})=>{
    if(!handoff){events.push('full');return success;}
    assert.deepEqual(handoff,[parts[0]]);
    events.push('part');
    return checks++===0?{status:'fix',summary:'临时端口错误'}:success;
  };
  verifyProject.supportsHandoff=true;
  const app=await lab(t,({role,cwd,prompt})=>{
    if(role===lead)return plans++?ready:plan(dev,docs);
    if(role===qa)return '两本书';
    if(role===review)return '检查过\nLAB PASS';
    events.push(role);
    if(role===dev){
      if(edits)assert.match(prompt,/临时端口错误/);
      writeFileSync(join(cwd,parts[0],'demo.txt'),String(++edits));
    }else writeFileSync(join(cwd,parts[1],'memo.md'),'说明');
    return '已修改';
  },{verifyProject});
  const t1=await app.send(start());
  assert.deepEqual(events,[dev,'part',dev,'part',docs,'full']);
  assert.equal(t1.status,'review',t1.error);
  assert.equal(t1.verification.status,'pass');
  assert.equal(t1.handoff.status,'pass');
});

for(const mode of ['success','blocked','sensitive','changed']){
  test('只读审查受阻，按清单恢复且不占业务返工次数 '+mode,async t=>{
    let leads=0,writes=0;
    const audits=[];
    const app=await lab(t,({role,cwd,prompt,readOnly,id})=>{
      if(role===lead)return ++leads===1?plan(dev):ready;
      if(role===qa)return '分类、标签与刷新';
      const file=join(cwd,parts[0],'catalog.md');
      if(role===dev){
        writes++;
        writeFileSync(file,mode==='sensitive'?'apiKey=example':'完整原件内容');
        return '已提交';
      }
      assert.equal(role,review);
      assert.ok(readOnly);
      audits.push(id);
      if(audits.length===1){
        assert.doesNotMatch(prompt,/完整原件内容/);
        if(mode==='changed')writeFileSync(file,'候选已改变');
        return '工具环境不可用\nLAB BLOCKED';
      }
      assert.equal(audits.length,2);
      assert.notEqual(audits[0],id);
      assert.match(prompt,/完整原件内容/);
      assert.match(prompt,/已通过工具验证/);
      return mode==='success'?'已核对正文\nLAB PASS':'仍缺证据\nLAB BLOCKED';
    });
    const task=await app.send(start());
    assert.equal(task.status,mode==='success'?'review':'failed',task.error);
    if(mode!=='success')assert.match(task.error,/审查受阻|复审仍受阻/);
    assert.equal(audits.length,['success','blocked'].includes(mode)?2:1);
    assert.equal(writes,1);
    assert.equal(task.budget?.count??0,0);
    assert.equal(task.version,mode==='success'?1:0);
    assert.doesNotMatch(JSON.stringify(task),/完整原件内容|apiKey=example/);
  });
}
