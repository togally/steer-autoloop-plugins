import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';

export const previewPolicy="sandbox allow-scripts allow-same-origin allow-modals allow-forms; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
const types={html:'text/html',css:'text/css',js:'text/javascript',mjs:'text/javascript',json:'application/json'};
const entry=t=>t?.project?.entry?t.files.find(f=>f.preview&&f.name===t.project.entry):
  t?.files.find(f=>f.preview&&f.name==='index.html')??t?.files.find(f=>f.preview&&f.name.endsWith('.html'));

// 单任务独立回环端口，只有通过摘要核验的交付文件。脚本与验证页不同源，不能读 MQTT 网关。
export async function startPreview({getTask,file}){
  const prefix='/'+randomUUID()+'/';
  let origin;
  const server=createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy','same-origin');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('Content-Security-Policy',previewPolicy);
    try{
      if(req.method!=='GET'||req.headers.host!==origin.host||!req.url.startsWith(prefix))throw Error();
      const t=getTask();
      if(!t||!['review','done'].includes(t.status))throw Error();
      const name=decodeURIComponent(req.url.slice(prefix.length).split('?')[0]);
      const type=types[name.split('.').pop()];
      if(typeof type!=='string'||!t.files.some(f=>f.preview&&f.name===name))throw Error();
      const body=await file(t.id,name);
      if(typeof body!=='string'||getTask()?.version!==t.version||!['review','done'].includes(getTask().status))throw Error();
      res.writeHead(200,{'Content-Type':type+'; charset=utf-8'});res.end(body);
    }catch{res.writeHead(404);res.end('Preview unavailable.');}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  origin=new URL('http://127.0.0.1:'+server.address().port);
  return {url:()=>origin.origin+prefix+entry(getTask()).name.split('/').map(encodeURIComponent).join('/'),
    close:()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();})};
}
export function previewable(t){
  return !!(t&&['review','done'].includes(t.status)&&entry(t));
}
