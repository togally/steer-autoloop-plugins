import test from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {startWeb} from '../steer-engine-management/lab/web.mjs';

async function setup(t,overrides={}){
  const state={connected:true,worker:{online:true},tasks:[],log:[]};
  const commands=[],files=[];
  const app=await startWeb({
    getState:()=>state,
    command:async body=>{commands.push(body);return {ok:true,taskId:body.taskId??'new-id'};},
    file:async (taskId,name)=>{files.push({taskId,name});return '<script>document.write(1)</script>';},
    ...overrides
  });
  t.after(()=>app.close());
  const get=(path,opts)=>fetch(app.url+path,opts);
  const headers={Origin:app.url,'Content-Type':'application/json','X-Lab-Request':'1'};
  const post=(body,extra={})=>get('/api/command',{
    method:'POST',headers:{...headers,...extra},body:typeof body==='string'?body:JSON.stringify(body)
  });
  return {app,state,get,post,commands,files,headers};
}

// 通过原生 HTTP 构造 Host 与分块请求，避免 fetch 自动填充首部掩盖测试条件。
function raw(port,path,headers,chunks=[]){
  return new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port,path,method:chunks.length?'POST':'GET',headers},res=>{
      res.resume();
      res.once('end',()=>resolve(res.statusCode));
    });
    req.on('error',reject);
    for(const chunk of chunks)req.write(chunk);
    req.end();
  });
}

test('仅在 IPv4 回环地址提供三份静态资源、实时状态与纯文本附件',async t=>{
  const {app,get,state,files}=await setup(t);
  assert.equal(app.url,'http://127.0.0.1:'+app.port);
  for(const [route,type] of [['/','text/html'],['/index.html','text/html'],['/app.js','text/javascript'],['/style.css','text/css']]){
    const res=await get(route);
    assert.equal(res.status,200);
    assert.equal(res.headers.get('content-type'),type+'; charset=utf-8');
    assert.equal(res.headers.get('cache-control'),'no-store');
    assert.equal(res.headers.get('x-content-type-options'),'nosniff');
    assert.match(res.headers.get('content-security-policy'),/frame-ancestors 'none'/);
    assert.ok((await res.text()).length>0);
  }
  for(const path of ['/web.mjs','/../codex.mjs','/%2Fapp.js','/public/index.html'])
    assert.equal((await get(path)).status,404);
  assert.deepEqual(await (await get('/api/state')).json(),state);
  const name='原型/版本 1.html',taskId='a-1';
  const res=await get('/api/file?'+new URLSearchParams({taskId,name}));
  assert.equal(res.headers.get('content-type'),'text/plain; charset=utf-8');
  assert.equal(res.headers.get('x-content-type-options'),'nosniff');
  assert.match(res.headers.get('content-security-policy'),/sandbox/);
  assert.equal(await res.text(),'<script>document.write(1)</script>');
  for(const query of ['taskId=a','name=test','taskId=a&name=x&name=y','taskId=a&name=../x','taskId=a&name=%2Ftmp','taskId=a&name=C%3A%5Cdata','taskId=a&name=%00']){
    assert.equal((await get('/api/file?'+query)).status,400);
  }
  assert.deepEqual(files,[{taskId,name}]);
});

test('实时流首次、广播与重连都发整份状态，关闭网关不会等待 SSE 超时',{timeout:5000},async t=>{
  const {app,get,state}=await setup(t);
  async function watch(){
    const res=await get('/api/events');
    assert.equal(res.status,200);
    assert.match(res.headers.get('content-type'),/^text\/event-stream/);
    const reader=res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer='';
    async function next(){
      while(!buffer.includes('\n\n')){
        const part=await reader.read();
        assert.equal(part.done,false);
        buffer+=part.value;
      }
      const newline=buffer.indexOf('\n\n');
      const frame=buffer.slice(0,newline);
      buffer=buffer.slice(newline+2);
      assert.ok(frame.startsWith('data: '));
      return JSON.parse(frame.slice(6));
    }
    assert.deepEqual(await next(),state);
    return {reader,next};
  }
  const first=await watch(),second=await watch();
  state.log.push({text:'多行\n内容\n\ndata: 不单独成帧'});
  app.update();
  for(const client of [first,second])assert.deepEqual(await client.next(),state);
  await first.reader.cancel();
  const third=await watch();
  state.connected=false;
  app.update();
  for(const client of [second,third])assert.deepEqual(await client.next(),state);
  await app.close();
  await app.close();
  app.update();
});

test('拒绝错误 Host、跨站读取和缺少同源标记的命令，不能触发回调',async t=>{
  const {app,get,headers,post,commands,files}=await setup(t);
  const data={action:'task.start',text:'验证'};
  assert.equal(await raw(app.port,'/api/state',{Host:'example.invalid:'+app.port}),403);
  assert.equal(await raw(app.port,'/api/state',{Host:'127.0.0.1'}),403);
  for(const other of [{Origin:'null'},{Origin:'http://127.0.0.1:2'},{Origin:'https://example.invalid'},
    {Referer:'http://example.invalid/'},{'Sec-Fetch-Site':'cross-site'},{'Sec-Fetch-Site':'same-site'}]){
    const response=await get('/api/state',{headers:other});
    assert.equal(response.status,403);
    assert.equal(response.headers.get('access-control-allow-origin'),null);
    assert.equal((await get('/api/file?taskId=t&name=f',{headers:other})).status,403);
    assert.equal((await post(data,other)).status,403);
  }
  for(const key of ['Origin','X-Lab-Request']){
    const incomplete={...headers};delete incomplete[key];
    assert.equal((await get('/api/command',{method:'POST',headers:incomplete,body:JSON.stringify(data)})).status,403);
  }
  assert.equal((await post(data,{'X-Lab-Request':'0'})).status,403);
  assert.equal((await get('/api/command')).status,405);
  assert.equal((await get('/api/command',{method:'OPTIONS'})).status,405);
  assert.equal((await get('/api/state',{method:'POST',headers})).status,405);
  assert.equal(files.length,0);
  assert.equal(commands.length,0);
});

test('只转交约定的命令字段，审核和驳回必须带版本号',async t=>{
  const {post,commands}=await setup(t);
  const taskId='a-1';
  const accepted=[
    {action:'task.start',text:'验证'},{action:'task.message',taskId,text:'追加要求'},
    {action:'task.approve',taskId,version:0},{action:'task.reject',taskId,version:'v-3',text:'修改标题'},
    ...['pause','resume','cancel','status'].map(op=>({action:'task.'+op,taskId})),
    {action:'catalog.refresh'}
  ];
  for(const data of accepted){
    const response=await post(data,{'Content-Type':'application/json; charset=UTF-8'});
    assert.deepEqual(await response.json(),{ok:true,taskId:data.taskId??'new-id'});
  }
  const denied=[null,[],{action:'task.delete',taskId},{action:'task.message',text:'abc'},
    {action:'task.start',text:' '},{action:'task.approve',taskId},{action:'task.reject',taskId,version:1},
    {action:'task.reject',taskId,version:null,text:'调整'},{action:'task.cancel',taskId:'../bad'},
    {action:'task.approve',taskId,version:-2},{action:'catalog.refresh',config:'untrusted'}];
  for(const data of denied)assert.equal((await post(data)).status,400);
  assert.deepEqual(commands,accepted);
});

test('校验实际读取字节数、分块内容、编码和 JSON，不解析过大命令',async t=>{
  const {app,post,commands,headers}=await setup(t);
  const data={action:'task.start',text:'测试'};
  assert.equal((await post(data,{'Content-Type':'text/plain'})).status,415);
  assert.equal((await post(data,{'Content-Encoding':'gzip'})).status,415);
  assert.equal((await post('{"action":')).status,400);
  assert.equal((await post({action:'task.start',text:'测'.repeat(23000)})).status,413);
  const chunks=['{"action":"task.start","text":"','a'.repeat(32768),'b'.repeat(32768),'"}'];
  assert.equal(await raw(app.port,'/api/command',headers,chunks),413);
  assert.equal(await raw(app.port,'/api/command',headers,[chunks[0],Buffer.from([0xff]),chunks[3]]),400);
  assert.equal(commands.length,0);
});

test('简短错误用于页面反馈，敏感文本及异常细节不会发给网页',async t=>{
  const {get,post}=await setup(t,{
    command:async ({text})=>{throw Object.assign(new Error(text),{payload:'private-data'});},
    file:async()=>{throw new Error('ENOENT: /private/credentials');}
  });
  const res=await post({action:'task.start',text:'节点离线，请稍后重试。'});
  assert.deepEqual(await res.json(),{error:'节点离线，请稍后重试。'});
  for(const text of ['secret-api-key','password: hidden','<html>bad</html>','出错\n    at /private/path','x'.repeat(500)]){
    const err=await (await post({action:'task.start',text})).json();
    assert.deepEqual(Object.keys(err),['error']);
    assert.ok(err.error&&!err.error.includes(text));
  }
  const file=await get('/api/file?taskId=t&name=f');
  assert.equal(file.status,400);
  assert.doesNotMatch(await file.text(),/private|credentials|ENOENT/);
});

test('模拟用户消息逐条标记，自动验证不得替用户通过验收',async t=>{
  const {post,commands}=await setup(t);
  const verify={'X-Lab-Automation':'verify'};
  for(const body of [{action:'task.start',text:'记事小工具'},
    {action:'task.message',taskId:'t1',text:'只给自己用'},
    {action:'task.resume',taskId:'t1'},
    {action:'task.reject',taskId:'t1',version:1,text:'换个排序'}]){
    assert.equal((await post(body,verify)).status,200);
    assert.equal(commands.at(-1).automated,true);
  }
  assert.equal((await post({action:'task.approve',taskId:'t1',version:1},verify)).status,403);
  assert.equal((await post({action:'task.message',taskId:'t1',text:'自己的意见'})).status,200);
  assert.equal(commands.at(-1).automated,undefined);
});

test('审核网页从独立地址读取，保留同任务地址，返工期间和跨任务均不可取',async t=>{
  const {get,state,app}=await setup(t,{file:async(id,name)=>id+' '+name});
  const task={id:'one',status:'review',version:1,files:[{name:'index.html',preview:true},{name:'note.txt',preview:true}]};
  state.tasks=[task,{...task,id:'two'}];
  const page='/preview?taskId=one';
  const res=await get(page);
  assert.ok(res.ok);
  assert.notEqual(new URL(res.url).origin,app.url);
  const policy=res.headers.get('content-security-policy');
  assert.match(policy,/default-src 'none'/);
  // 本地 submit 事件可触发，实际提交表单及向外联网仍被阻止。
  assert.match(policy,/sandbox [^;]*allow-forms/);
  assert.match(policy,/form-action 'none'/);
  assert.equal(await res.text(),'one index.html');
  assert.equal((await fetch(new URL('note.txt',res.url))).status,404);
  assert.notEqual(new URL((await get('/preview?taskId=two')).url).origin,new URL(res.url).origin);
  task.status='running';
  assert.equal((await fetch(res.url)).status,404);
  assert.equal((await get(page)).status,404);
  task.status='review';task.version=2;
  assert.equal((await get(page)).url,res.url);
});
