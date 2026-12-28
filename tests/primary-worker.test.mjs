import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,mkdirSync,writeFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {primaryHandler} from '../steer-engine-management/primary-worker.mjs';
import {preparationGate} from '../steer-engine-management/worker-preparation.mjs';
import {PrimaryWorker} from '../steer-engine-management/lab/worker.mjs';

const ownerKey='a'.repeat(64);
const catalog={revision:'r1',roles:['lead','qa','review','writer'].map(name=>({
  name,promptKey:'steer-'+name+'-role',promptVersion:'v1',prompt:'岗位提示词',skills:[{name:'写作',version:'v2',body:'保留目录'}]}))};
function fixture(t,beforeRun=async()=>{}){
  const home=realpathSync.native(mkdtempSync(join(tmpdir(),'primary-')));
  const connection={workerKey:'sample',engineId:'911'};
  const signal=new AbortController(),prompts=[],spaces=[],preparations=preparationGate(home);
  const handler=primaryHandler({home,connection,signal:signal.signal,preparations,open:async({partition})=>{
    let pass=0;
    const worker=new PrimaryWorker({home:join(home,partition),production:true,notify(){},readCatalog:async()=>({roles:[]}),
      prepareProject:async({cwd})=>{
        mkdirSync(join(cwd,'docs'),{recursive:true});
        return {mode:'formal',revision:'r1',parts:['docs'],repositories:[{path:'docs',kind:'docs',tool:'docs'}],rules:[],checklist:['打开目录']};
      },
      verifyProject:async()=>({status:'pass',summary:'已验证'}),
      invoke:async({prompt,onThread,threadId=randomUUID(),cwd})=>{
        prompts.push(prompt);
        onThread(threadId);
        assert.match(prompt,/岗位提示词/);
        assert.match(prompt,/保留目录/);
        const role=prompt.match(/^岗位 (\S+) /m)[1];
        let text;
        if(role==='lead')text=++pass%2?'我来整理\nLAB {"action":"delegate","jobs":[{"role":"writer","goal":"整理文件","write":true}]}':'请审核\nLAB {"action":"review"}';
        if(role==='writer'){
          writeFileSync(join(cwd,'docs','index.md'),'目录'+pass+'😀'.repeat(8000));
          text='已整理';
        }
        if(role==='qa')text='测试目录';
        if(role==='review')text='已核验\nLAB PASS';
        return {threadId,text};
      },
    });
    await worker.init();
    spaces.push(worker);
    return {worker,beforeRun};
  }});
  t.after(async()=>{
    for(const w of spaces)await w.close();
    signal.abort();rmSync(home,{recursive:true,force:true});
  });
  async function send(action,extra={},requestId=randomUUID(),overrides={}){
    const frames=[];
    const message={schemaVersion:1,type:'RD_PRIMARY',requestId,sessionId:randomUUID(),expiresAt:Date.now()+30000,
      prompt:JSON.stringify({action,ownerKey,...extra}),...overrides};
    await handler(message,async f=>frames.push(f));
    if(!frames.length)return;
    assert.deepEqual(frames.map(f=>f.status),['STREAMING','DONE']);
    assert.ok(frames.every(f=>f.requestId===requestId&&f.sessionId===message.sessionId&&f.text.length<=12000));
    assert.doesNotMatch(frames.at(-1).text,/岗位提示词|保留目录/);
    return JSON.parse(frames.at(-1).text);
  }
  return {send,spaces,home,prompts,async finish(id){await spaces[0].active.get(id)?.done;return send('status',{taskId:id});}};
}
test('主任务按用户隔离，重复派单、原单驳回、只读文件分页和按版本审核',async t=>{
  const {send,spaces,finish,home}=fixture(t),taskId=randomUUID(),start={catalog,text:'整理读书笔记'};
  const [first,retry]=await Promise.all([send('start',start,taskId),send('start',start,taskId)]);
  assert.equal(first.task?.id,taskId,first.error);
  assert.equal(retry.task.id,taskId);
  const initial=await finish(taskId);
  assert.equal(initial.task.status,'review',JSON.stringify(initial));
  assert.equal(spaces[0].tasks.get(taskId).scope,'formal');
  assert.equal((await send('list')).tasks.length,1);
  assert.equal((await send('list',{offset:1})).tasks.length,0);
  assert.equal((await send('status',{taskId,ownerKey:'b'.repeat(64)})).ok,false);
  assert.equal((await send('start',{...start,text:'其他'},taskId)).ok,false);
  assert.equal((await send('file',{taskId,name:'../task.json'})).ok,false);
  let content='',more=true;
  while(more){
    const result=await send('file',{taskId,name:'docs/index.md',offset:content.length});
    assert.ok(result.ok);content+=result.content;more=result.more;
  }
  assert.equal(content,'目录1'+'😀'.repeat(8000));
  assert.ok((await send('reject',{taskId,version:1,text:'修改目录'})).ok);
  const next=await finish(taskId);
  assert.equal(next.task.version,2,JSON.stringify(next));
  assert.equal((await send('approve',{taskId,version:1})).ok,false);
  assert.equal((await send('approve',{taskId,version:2})).task.status,'done');
  assert.equal(readdirSync(join(home,'steer-node','worker-preparing')).length,0);
});
test('旧聊天、过期、缺目录、升级锁与未知指令都不能启动任务',async t=>{
  const {send,spaces,home}=fixture(t);
  for(const overrides of [{type:'RD_CHAT'},{expiresAt:Date.now()-1},{sessionId:''}])
    assert.equal(await send('start',{catalog,text:'任务'},randomUUID(),overrides),undefined);
  assert.equal((await send('start',{text:'任务'})).ok,false);
  assert.equal((await send('task.start',{catalog,text:'任务'})).ok,false);
  assert.equal((await send('start',{ownerKey:'../',catalog,text:'任务'})).ok,false);
  mkdirSync(join(home,'steer-node','upgrade.lock'));
  assert.equal((await send('start',{catalog,text:'任务'})).ok,false);
  assert.equal(spaces[0].tasks.size,0);
});
test('整单按项目和事项隔离，首轮资料传到协作会话，重发和驳回沿用原上下文',async t=>{
  const {send,spaces,finish,prompts}=fixture(t),taskId=randomUUID();
  const assignment={projectId:randomUUID(),projectName:'笔记',issueId:randomUUID(),preferences:[{text:'每行保留原始页码'}]};
  const start={catalog,text:'整理读书笔记',assignment};
  assert.equal((await send('start',start,taskId)).task.projectId,assignment.projectId);
  const result=await finish(taskId);
  assert.equal(result.task.status,'review');
  assert.equal(result.task.issueId,assignment.issueId);
  assert.equal((await send('list')).tasks[0].projectName,'笔记');
  assert.ok(prompts.filter(p=>p.includes('每行保留原始页码')).length>=2);
  assert.ok((await send('start',{...start,assignment:{...assignment,preferences:[]}},taskId)).ok);
  assert.equal((await send('start',{...start,assignment:{...assignment,issueId:randomUUID()}},taskId)).ok,false);
  assert.equal((await send('start',{...start,assignment:{issueId:assignment.issueId}})).ok,false);
  assert.equal((await send('message',{taskId,text:'改名',assignment})).ok,false);
  assert.ok((await send('reject',{taskId,version:1,text:'重新排序'})).ok);
  assert.equal((await finish(taskId)).task.version,2);
  assert.deepEqual(spaces[0].tasks.get(taskId).assignment,assignment);
  const other=randomUUID();
  assert.ok((await send('start',{...start,assignment:{...assignment,projectId:randomUUID()}},other)).ok);
  await finish(other);
  const [one,two]=spaces[0].tasks.values();
  assert.notDeepEqual(one.threads,two.threads);
  assert.equal((await send('list')).tasks.length,2);
});
test('升级后重放旧的研发消息不会创建岗位事件，普通插件仍按授权走原通道',async()=>{
  const {submitBusinessEvent}=await import('../steer-engine-management/business-bindings.mjs');
  const {developmentSource}=await import('../steer-engine-management/builtin-source.mjs');
  const settings={engineId:'1',engineEpoch:'abc'},signal=new AbortController().signal;
  const event={...settings,schemaVersion:1,operationId:'121',traceId:'121',tenant:'steer',
    createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+30000).toISOString()};
  const path=join(tmpdir(),randomUUID()),ordinary='steer-ext-42';
  const deliver=(type,payload)=>submitBusinessEvent(path,settings,{...event,type,payload},()=>assert.fail(),signal);
  for(const type of ['PLUGIN_EVENT','DEVELOPMENT_EVENT']){
    await deliver(type,{pluginKey:developmentSource,type:'rd.role.product'});
    await deliver(type,{pluginKey:ordinary,development:{task:'1'}});
  }
  await deliver('DEVELOPMENT_EVENT',{pluginKey:ordinary});
  // 空目录没有授权文件，普通插件必须继续核验绑定。
  await assert.rejects(deliver('PLUGIN_EVENT',{pluginKey:ordinary}),{code:'ENOENT'});
});

test('中止后补充消息仍须经过节点运行检查，失败时保留现场',async t=>{
  let checks=0;
  const {send,spaces,finish}=fixture(t,async()=>{if(checks++)throw Error('节点尚未就绪');});
  const taskId=randomUUID();
  await send('start',{catalog,text:'整理读书笔记'},taskId);
  await finish(taskId);
  const task=spaces[0].tasks.get(taskId);
  task.status='failed';
  const original=structuredClone(task);
  const reply=await send('message',{taskId,text:'保留原来的目录'});
  assert.equal(reply.ok,false);
  assert.equal(checks,2);
  assert.deepEqual(task,original);
});

test('正式首单仅接收无凭据的 GitHub 或 Codeup 仓库，混合地址按初始快照冻结',async t=>{
  const {send,spaces,finish,prompts}=fixture(t),id=randomUUID();
  const row={kind:'code',path:'codeup.aliyun.com/team/apps/demo',branch:'develop',
    cloneUrl:'git@codeup.aliyun.com:team/apps/demo.git'};
  const assignment={projectId:randomUUID(),projectName:'示例',repositories:[row,
    {kind:'docs',path:'org/.github',branch:'main'}]};
  const request={catalog,text:'整理文档',assignment};
  for(const patch of [{cloneUrl:'https://fixture-unsafe@codeup.aliyun.com/team/apps/demo.git'},
    {path:'team/demo'},{privateKey:'fixture-unsafe'},{cloneUrl:'git@other:team/apps/demo.git'}]){
    const result=await send('start',{...request,assignment:{...assignment,repositories:[{...row,...patch}]}},id);
    assert.equal(result.ok,false);
    assert.doesNotMatch(result.error,/fixture-unsafe/);
    assert.equal(spaces[0].tasks.size,0);
    assert.equal(prompts.length,0);
  }
  assert.ok((await send('start',request,id)).ok);
  await finish(id);
  assert.ok((await send('start',{...request,assignment:{...assignment,repositories:[]}},id)).ok);
  assert.deepEqual(spaces[0].tasks.get(id).assignment,assignment);
});
