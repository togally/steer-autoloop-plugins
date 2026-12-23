import assert from 'node:assert/strict';
import test from 'node:test';
import {verify} from '../steer-engine-management/lab/verify.mjs';

// 只核对验证脚本本身。HTTP 经真实 MQTT 的派工和验收由 lab-chain.test.mjs 单独覆盖。
function scenario(t,{ask=true,same=false,manual=false}={}){
  const actions=[],task={id:'fitness',revision:'r1',version:0,messages:[],agents:[],
    files:[{preview:true,name:'index.html'}]};
  const worker={mode:'codex'},catalog={revision:task.revision};
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    const {pathname,searchParams}=new URL(url);
    if(pathname==='/api/state')return Response.json({worker,catalog,connected:true,tasks:actions.length?[task]:[]});
    if(pathname==='/api/file'){
      assert.equal(searchParams.get('taskId'),task.id);
      assert.equal(searchParams.get('name'),'index.html');
      return new Response('<h1>训练记录 '+(same?1:task.version)+'</h1>');
    }
    assert.equal(pathname,'/api/command');
    assert.equal(options.headers['X-Lab-Automation'],'verify');
    const {action,text,taskId,version}=JSON.parse(options.body);
    assert.doesNotMatch(text,/工程师|委派|Agent|\.html|localStorage/i);
    if(actions.length)assert.equal(taskId,task.id);
    if(action==='task.reject')assert.equal(version,1);
    actions.push(action);
    task.messages.push({role:'user',text,automated:!manual});
    if(ask&&actions.length===1)task.status='waiting';
    else{
      task.status='review';
      task.version++;
      task.agents.push({name:'开发',status:'done',skills:[{name:'手册'}]},{name:'代码审查',status:'done'});
    }
    return Response.json({taskId:task.id});
  });
  return {actions,task};
}

const url='http://127.0.0.1:4317';
test('健身场景只描述使用者需求，模拟一次补充与原单驳回，二次交付停在待审核',async t=>{
  const {actions,task}=scenario(t);
  const result=await verify(url);
  assert.deepEqual(actions,['task.start','task.message','task.reject']);
  assert.match(task.messages[0].text,/备忘录.*训练记录/);
  assert.match(task.messages[1].text,/上次每组/);
  assert.match(task.messages[2].text,/左手.*右手/);
  assert.equal(result.status,'review');
  assert.equal(result.answered,true);
  assert.notEqual(result.first.digest,result.second.digest);
});
test('主 Agent 未追问时不插入补充，未改变网页不能算返工完成',async t=>{
  const {actions}=scenario(t,{ask:false,same:true});
  await assert.rejects(verify(url),/没有检测到网页变化/);
  assert.deepEqual(actions,['task.start','task.reject']);
});
test('模拟用户标记缺失时不自动补充或驳回',async t=>{
  const {actions}=scenario(t,{manual:true});
  await assert.rejects(verify(url),/停止自动操作/);
  assert.deepEqual(actions,['task.start']);
});

test('第二版模拟验收需要业务操作回执，不能只凭静态审查',async t=>{
  const {task,actions}=scenario(t,{ask:false});
  task.protocol=2;
  task.scenarios=['实际添加'];
  task.browser={status:'skip'};
  await assert.rejects(verify(url),/缺少本轮业务场景实测/);
  assert.deepEqual(actions,['task.start']);
});
