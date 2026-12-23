import {startPreview,previewable} from './preview.mjs';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';

const maxBody=64*1024;
const commands=new Map([
  ['task.start',['text']],['task.message',['taskId','text']],['task.evidence',['taskId','version','text']],
  ['task.approve',['taskId','version']],['task.reject',['taskId','version','text']],
  ...['pause','resume','cancel','status'].map(key=>['task.'+key,['taskId']]),
  ['catalog.refresh',[]]
]);

class RequestError extends Error {
  constructor(status,message){super(message);this.status=status;}
}

function check(ok,message,status=400){
  if(!ok)throw new RequestError(status,message);
}

// 回调只向页面传递简短的业务提示，不暴露上游响应、路径、凭据或调用栈。
function safeMessage(error){
  const message=error instanceof Error?error.message:'';
  if(typeof message!=='string'||!message.trim()||message.length>180||
      !/^[\p{L}\p{N} .，。；：、！？…（）()·:_-]+$/u.test(message)||
      /secret|token|password|passwd|cookie|api.?key|authorization|bearer|credential|密码|凭据|密钥|[a-z0-9_-]{28}/i.test(message))
    return '请求未完成，请核对连接和任务状态。';
  return message;
}

function json(res,status,value){
  const body=JSON.stringify(value);
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
  res.end(body);
}
function id(value){
  return typeof value==='string'&&/^[a-z0-9][a-z0-9_.:-]{0,127}$/i.test(value);
}
function short(value,limit){
  return typeof value==='string'&&value.isWellFormed()&&value.length<=limit&&value.trim()&&!/[\x00-\x1f\x7f]/.test(value);
}
function validate(body){
  const fields=body?.action==='task.start'&&Object.hasOwn(body,'scope')?['text','scope']:commands.get(body?.action);
  if(fields?.includes('scope'))check(['trial','rehearsal'].includes(body.scope),'接单方式无效。');
  check(fields,'不支持的操作。');
  check(Object.keys(body).length===fields.length+1&&fields.every(k=>Object.hasOwn(body,k)),'命令参数不正确。');
  if(fields.includes('taskId'))check(id(body.taskId),'任务编号不正确。');
  if(fields.includes('version'))check((Number.isSafeInteger(body.version)&&body.version>=0)||short(body.version,160),'缺少有效的审核版本。');
  if(fields.includes('text'))check(typeof body.text==='string'&&body.text.isWellFormed()&&body.text.trim()&&!body.text.includes('\0'),'请输入有效内容。');
  return body;
}
async function readCommand(req){
  const headers=req.headers;
  check(headers['x-lab-request']==='1','缺少本地请求标记。',403);
  check(!headers['content-encoding']&&req.headersDistinct['content-type']?.length===1&&
    /^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?$/i.test(headers['content-type']),'仅接受 UTF-8 JSON。',415);
  check(Number(headers['content-length']??0)<=maxBody,'请求内容过大。',413);
  const chunks=[];
  let size=0;
  for await(const chunk of req.iterator({destroyOnReturn:false})){
    size+=chunk.length;
    check(size<=maxBody,'请求内容过大。',413);
    chunks.push(chunk);
  }
  let data;
  try{data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}
  catch{throw new RequestError(400,'请提交有效的 JSON。');}
  return validate(data);
}

function sameOrigin(req,url){
  const headers=req.headers;
  check(req.headersDistinct.host?.length===1&&headers.host===url.host,'仅允许本机地址。',403);
  if(headers.origin!==undefined||req.method==='POST')
    check(headers.origin===url.origin,'仅允许本机同源请求。',403);
  if(headers['sec-fetch-site']!==undefined)
    check(['same-origin','none'].includes(headers['sec-fetch-site']),'不接受跨站请求。',403);
  if(headers.referer!==undefined)
    check(URL.parse(headers.referer)?.origin===url.origin,'请求来源不正确。',403);
  check(req.url.startsWith('/')&&!req.url.startsWith('//')&&!req.url.includes('#'),'请求地址不正确。');
}

function securityHeaders(res){
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Cross-Origin-Resource-Policy','same-origin');
  res.setHeader('Referrer-Policy','same-origin');
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
}

async function assets(){
  const paths=new Map();
  for(const [name,type] of [['index.html','text/html'],['app.js','text/javascript'],['style.css','text/css']]){
    const data=await readFile(new URL('./public/'+name,import.meta.url));
    paths.set('/'+name,{data,type:type+'; charset=utf-8'});
  }
  paths.set('/favicon.ico',{type:'image/svg+xml',data:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#5055da"/><path stroke="white" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" fill="none" d="m6 9 6 15 4-10 4 10 6-15"/></svg>')});
  paths.set('/',paths.get('/index.html'));
  return paths;
}

export async function startWeb({port=0,getState,command,file}){
  if(!Number.isInteger(port)||port<0||port>65535)throw new RangeError('本地端口无效。');
  const pages=await assets(),clients=new Map(),previews=new Map();
  let local,closing;
  const snapshot=()=>'data: '+JSON.stringify(getState())+'\n\n';
  function subscribe(res){
    const first=snapshot();
    res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no'});
    clients.set(res,null);
    res.on('close',()=>clients.delete(res));
    res.on('drain',()=>{
      const frame=clients.get(res);
      if(frame){clients.set(res,null);res.write(frame);}
    });
    res.write(first);
  }
  function update(){
    if(!clients.size)return;
    const frame=snapshot();
    for(const res of clients.keys()){
      // 慢客户端只保留最后一份完整状态，不积压每一次增量。
      if(res.writableNeedDrain)clients.set(res,frame);
      else res.write(frame);
    }
  }
  async function route(req,res){
    sameOrigin(req,local);
    const [path,query='']=req.url.split(/\?(.*)/s,2);
    if(path==='/api/command'){
      check(req.method==='POST','该接口仅接受 POST。',405);
      check(!query,'命令参数必须放在请求体中。');
      const body=await readCommand(req);
      // 标记仅用于区分验证输入，不赋予任何额外权限。
      if(req.headers['x-lab-automation']==='verify'){
        check(['task.start','task.message','task.reject','task.resume','task.evidence'].includes(body.action),'自动验证不能代替本人确认。',403);
        body.automated=true;
      }
      const result=await command(body);
      check(result?.ok===true,'未收到命令确认。',502);
      return json(res,200,{ok:true,taskId:result.taskId});
    }
    check(req.method==='GET','该接口仅接受 GET。',405);
    const page=pages.get(path);
    if(page){
      res.writeHead(200,{'Content-Type':page.type});
      return res.end(page.data);
    }
    if(path==='/api/events')return subscribe(res);
    if(path==='/api/state')return json(res,200,getState());
    if(path==='/preview'){
      const taskId=new URLSearchParams(query).get('taskId');
      const getTask=()=>getState().tasks.find(t=>t.id===taskId);
      check(id(taskId)&&previewable(getTask()),'当前任务没有已审查的网页。',404);
      if(!previews.has(taskId)){
        check(previews.size<24,'同时打开的网页过多。');
        const session=startPreview({getTask,file});
        session.catch(()=>previews.delete(taskId));
        previews.set(taskId,session);
      }
      const preview=await previews.get(taskId);
      res.writeHead(302,{Location:preview.url(),'Referrer-Policy':'no-referrer'});
      return res.end();
    }
    if(path==='/api/file'){
      const params=new URLSearchParams(query),taskId=params.get('taskId'),name=params.get('name');
      check(params.size===2&&id(taskId)&&short(name,512)&&!/[\\:]/.test(name)&&
        name.split('/').every(part=>part&&part!=='.'&&part!=='..'),'文件参数不正确。');
      const content=await file(taskId,name);
      check(typeof content==='string','文件无法以文本预览。',502);
      res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8',
        'Content-Security-Policy':"default-src 'none'; sandbox; frame-ancestors 'none'"});
      return res.end(content);
    }
    throw new RequestError(404,'未找到该资源。');
  }
  const server=createServer({requestTimeout:15000,headersTimeout:10000},(req,res)=>{
    securityHeaders(res);
    route(req,res).catch(error=>{
      if(res.destroyed||res.headersSent)return res.destroy();
      if(!req.complete){res.setHeader('Connection','close');req.resume();}
      if(error instanceof RequestError)return json(res,error.status,{error:error.message});
      json(res,400,{error:safeMessage(error)});
    });
  });
  server.listen(port,'127.0.0.1');
  await once(server,'listening');
  const bound=server.address().port;
  local=new URL('http://127.0.0.1:'+bound);
  const heartbeat=setInterval(()=>{
    for(const res of clients.keys())if(!res.writableNeedDrain)res.write(': keepalive\n\n');
  },15000).unref();

  function close(){
    if(closing)return closing;
    clearInterval(heartbeat);
    for(const res of clients.keys())res.end();
    clients.clear();
    closing=Promise.all([new Promise(resolve=>server.close(resolve)),
      ...[...previews.values()].map(p=>p.then(v=>v.close(),()=>{}))]);
    server.closeAllConnections();
    return closing;
  }
  return {port:bound,url:local.origin,update,close};
}
