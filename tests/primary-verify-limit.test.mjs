import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {dir,manifest,store} from '../steer-engine-management/lab/files.mjs';
import {PrimaryWorker} from '../steer-engine-management/lab/worker.mjs';

const catalog={revision:'v1',roles:['lead','qa','review'].map(name=>({
  name,promptKey:'steer-'+name+'-role',prompt:'按本单职责核对',skills:[],promptVersion:'v1'
}))};
const question='缺少运行环境，可以先核对现有接口样例吗？';
const unavailable={status:'skip',summary:'未找到 JDK 21，未执行检查。'};

// 从已完成开发、尚未实测的正式原单恢复。只替换检查工具和模型，走真实消息、执行和落盘流程。
async function fixture(t,verify){
  const home=realpathSync.native(mkdtempSync(join(tmpdir(),'primary-verify-limit-')));
  const id=randomUUID(),root=dir(join(home,'tasks',id)),cwd=dir(join(root,'work'));
  writeFileSync(join(dir(join(cwd,'service')),'response.json'),'{"items":[]}');
  const files=manifest(cwd);
  const project={mode:'formal',revision:'v1',delivery:'native',parts:['service'],
    repositories:[{path:'service',kind:'code',tool:'java'}]};
  const acceptance={input:2,text:'核对空列表'};
  store(join(root,'task.json'),{id,scope:'formal',status:'paused',protocol:2,catalog,lead:'lead',project,
    inputSeq:2,reviewInput:2,acceptance,version:1,files,threads:{lead:'original'},checks:0,
    requests:{},agents:[],pending:[],messages:[{role:'user',text:'核对接口'},{role:'user',text:'也检查空列表'}]});
  const events=[];
  let worker;
  t.after(async()=>{await worker?.close();rmSync(home,{recursive:true,force:true});});
  async function boot(){
    await worker?.close();
    worker=new PrimaryWorker({home,production:true,leadAccess:true,readCatalog:async()=>catalog,notify(){},
      prepareProject:async({task})=>task.project,
      verifyProject:async args=>{
        events.push('verify');
        assert.equal(args.task.inputSeq,2);
        assert.deepEqual(args.files,files);
        return verify();
      },
      invoke:async({prompt,outputSchema,readOnly,leadAccess,threadId})=>{
        events.push(outputSchema?'ask':'review');
        assert.equal(readOnly,true);
        assert.ok(!leadAccess);
        if(outputSchema){
          assert.equal(threadId,undefined);
          assert.match(prompt,/JDK 21/);
          assert.match(prompt,/response\.json/);
          return {threadId:'discussion',text:JSON.stringify({action:'ask',choice:'',message:question})};
        }
        assert.match(prompt,/岗位 review v1/);
        assert.match(prompt,/"key":"verification","status":"pass"/);
        return {threadId:'review',text:'独立复核完成\nLAB PASS'};
      }});
    await worker.init();
  }
  await boot();
  const send=async(action,fields={})=>{
    await worker.handle({action,id:randomUUID(),taskId:id,expires:Date.now()+60000,...fields});
    await worker.active.get(id)?.done;
    return worker.tasks.get(id);
  };
  return {send,boot,events,files,acceptance};
}

test('正式原单实测两次跳过后先问本人，重启后只恢复原轮验收并独立复核',async t=>{
  let ready=false;
  const {send,boot,events,files,acceptance}=await fixture(t,()=>ready?{status:'pass',summary:'已核对空列表'}:unavailable);
  const waiting=await send('task.resume');
  assert.equal(waiting.status,'waiting',waiting.error);
  assert.deepEqual(events,['verify','verify','ask']);
  assert.equal(waiting.timing.retries,1);
  assert.equal(waiting.version,1);
  assert.equal(waiting.reviewInput,2);
  assert.equal(waiting.verification.status,'skip');
  assert.equal(waiting.reviewDigest,undefined);
  assert.ok(waiting.messages.some(m=>m.role==='lead'&&m.text===question));
  await assert.rejects(send('task.approve',{version:1}),/任务已变化/);

  await boot();
  ready=true;
  const reply={id:randomUUID(),text:'恢复原任务'};
  const reviewed=await send('task.message',reply);
  await send('task.message',reply);
  assert.equal(reviewed.status,'review',reviewed.error);
  assert.deepEqual(events,['verify','verify','ask','verify','review']);
  assert.equal(reviewed.inputSeq,2);
  assert.equal(reviewed.version,2);
  assert.deepEqual(reviewed.acceptance,acceptance);
  assert.deepEqual(reviewed.files,files);
  assert.deepEqual(reviewed.proofs.map(p=>p.status),['skip','skip','pass']);
  assert.ok(reviewed.proofs.every(p=>p.input===2&&p.digest===reviewed.reviewDigest));
  assert.equal(reviewed.limitation,undefined);
});

for(const sample of [
  {summary:'实测回执与本轮不符',integrityFailure:true},
  {summary:'等待外部实测回执',commits:[{path:'service',sha:'a'.repeat(40)}]}
]){
  test(sample.summary+'时保留原断点，不进入替代方案讨论',async t=>{
    const {send,events}=await fixture(t,()=>({status:'skip',...sample}));
    const task=await send('task.resume');
    assert.equal(task.status,'failed');
    assert.ok(task.error.includes(sample.summary),task.error);
    assert.equal(task.limitation,undefined);
    assert.equal(task.reviewInput,2);
    assert.equal(task.version,1);
    assert.equal(task.verification.status,'skip');
    assert.ok(events.length&&events.every(event=>event==='verify'));
    if(sample.commits)assert.deepEqual(events,['verify']);
  });
}
