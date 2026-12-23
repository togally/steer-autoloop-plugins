import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {lstat,mkdir,mkdtemp,open,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {createConnection,createServer} from 'node:net';
import {dirname,isAbsolute,join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {hash,manifest} from './files.mjs';

const host='127.0.0.1',sandbox='/usr/bin/sandbox-exec',entry='tests/Integration.swift';
const fix=summary=>({status:'fix',summary});
const skip=summary=>({status:'skip',summary});
const cancelled=()=>skip('已取消客户端与服务端联调。');
const unavailable=()=>skip('本机缺少可用的 macOS 沙箱、Swift、JDK 21 或端口核验工具，未完成联调。');
const environment=dir=>({HOME:dir,TMPDIR:dir,CFFIXED_USER_HOME:dir,LANG:'en_US.UTF-8',PATH:'/usr/bin:/bin'});

// 只从本轮清单取独立源文件，拒绝目录穿越、链接、参数注入和清单生成后的内容变化。
async function repository(path){
  if(!isAbsolute(path)||!(await lstat(path)).isDirectory())throw Error();
  const root=await realpath(path),files=manifest(root);
  async function source(name){
    const proof=files.find(f=>f.name===name),path=join(root,name);
    if(!proof||!proof.size||proof.size>2*1024*1024||await realpath(path)!==path)throw Error();
    const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
      const stat=await fd.stat(),data=Buffer.alloc(proof.size+1);
      if(!stat.isFile()||stat.nlink!==1||stat.size!==proof.size||(await fd.read(data)).bytesRead!==proof.size)
        throw Error();
      const bytes=data.subarray(0,proof.size);
      if(hash(bytes)!==proof.digest)throw Error();
      return bytes;
    }finally{await fd.close();}
  }
  return {files,source};
}

async function stageSwift(ios,dir){
  const {source}=await repository(ios);
  const data=await source(entry);
  const firstBreak=data.indexOf(10);
  if(firstBreak<0||firstBreak>4096)throw Error();
  const header=data.toString('utf8',0,firstBreak).trimEnd();
  if(!header.startsWith('// Sources: '))throw Error();
  const names=header.slice('// Sources: '.length).trim().split(/\s+/);
  if(!names.length||names.length>128||new Set(names).size!==names.length)throw Error();
  const files=['Integration.swift'];
  await writeFile(join(dir,files[0]),data,{flag:'wx',mode:0o400});
  for(const name of names){
    if(!name.endsWith('.swift')||/(^|\/)(?:tests?|Package\.swift|Integration\.swift)(\/|$)/i.test(name)
        ||/Tests?(?:\.swift|\/)/.test(name))
      throw Error();
    const target='Source'+files.length+'.swift';
    await writeFile(join(dir,target),await source(name),{flag:'wx',mode:0o400});
    files.push(target);
  }
  return files;
}

async function stageJava(java,dir){
  const {source,files}=await repository(java),names=[];
  for(const {name} of files){
    if(!/^src\/main\/java\/.+\.java$/.test(name))continue;
    const target=join(dir,name);
    await mkdir(dirname(target),{mode:0o700,recursive:true});
    await writeFile(target,await source(name),{flag:'wx',mode:0o400});
    names.push(name);
  }
  if(!names.length)throw Error();
  return names;
}

// 只用固定工具和环境。启动行仅走两端匿名管道，任何进程原文都不得写入报告。
function launch(ctx,file,args,cwd,{env={},input,limit=512*1024,timeout=30000,server=false}={}){
  ctx.signal.throwIfAborted();
  const child=spawn(file,args,{cwd,env:{...environment(cwd),...env},detached:true,stdio:['pipe','pipe','pipe']});
  const stop=()=>{
    if(child.pid&&child.exitCode===null&&child.signalCode===null){
      try{process.kill(-child.pid,'SIGKILL');}catch{ /* 已结束 */ }
    }
  };
  const timer=setTimeout(stop,timeout);
  ctx.signal.addEventListener('abort',stop,{once:true});
  let resolveStart,bytes=0,overflow=false;
  const stdout=[],stderr=[];
  const started=new Promise(resolve=>{resolveStart=resolve;});
  function collect(list,chunk){
    bytes+=chunk.length;
    if(bytes>limit){overflow=true;stop();return;}
    list.push(chunk);
    if(server&&list===stdout&&resolveStart){
      const buffer=Buffer.concat(list),first=buffer.indexOf(10),second=first<0?-1:buffer.indexOf(10,first+1);
      if(second!==-1){
        resolveStart(buffer.subarray(0,second+1));
        resolveStart=null;
      }
    }
  }
  child.stdout.on('data',chunk=>collect(stdout,chunk));
  child.stderr.on('data',chunk=>collect(stderr,chunk));
  child.stdin.on('error',()=>{});
  child.stdin.end(input);
  let missing=false;
  child.once('error',()=>{missing=true;});
  const done=new Promise(resolve=>child.on('close',code=>{
    clearTimeout(timer);
    ctx.signal.removeEventListener('abort',stop);
    resolveStart?.(null);
    const error=Buffer.concat(stderr).toString();
    resolve({ok:code===0&&!overflow,missing:missing||/^sandbox-exec:/m.test(error),
      stdout:Buffer.concat(stdout).toString(),error,overflow});
  }));
  return {done,started,pid:child.pid,stop,alive:()=>child.exitCode===null&&child.signalCode===null&&!overflow};
}

function isolate(ctx,profile,tool,args,cwd,paths,options){
  const params=Object.entries({TOOL:tool,...paths}).flatMap(([k,v])=>['-D',k+'='+v]);
  return launch(ctx,sandbox,[...params,'-p',profile,tool,...args],cwd,options);
}

// 编译器没有网络，生成的客户端不能再执行编译器或读取源码。
const swiftCompiler=String.raw`(version 1)
(deny default)
(import "dyld-support.sb")
(allow file-read* file-map-executable process-exec
 (subpath "/System/Library") (subpath "/usr/bin") (subpath "/usr/lib") (subpath "/usr/libexec")
 (subpath "/bin") (subpath "/Library/Developer") (subpath "/Library/Apple/System")
 (regex #"^/Applications/Xcode[^/]*\.app/"))
(allow file-read*
 (literal "/") (literal "/private") (literal "/private/tmp") (literal "/Applications")
 (literal "/Library") (subpath "/usr/share") (literal "/Library/Preferences/com.apple.dt.Xcode.plist")
 (literal "/private/var/db/xcode_select_link") (literal "/private/etc/localtime") (literal "/dev/urandom")
 (literal "/dev/null") (literal "/dev/random"))
(allow file-read* file-write* (subpath (param "DIR")) (literal "/dev/null"))
(allow file-read-metadata)
(deny file-read-metadata (subpath "/Users"))
(allow sysctl-read process-fork)
(allow signal (target self))`;

// Foundation 读取进程包信息时需要访问二进制所在目录本身，不授予其子文件读取权。
const swiftClient=port=>`(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-exec (literal (param "TOOL")))
(allow file-read* (literal (param "BIN")) (literal "/private/etc/localtime")
 (subpath "/usr/share/icu") (subpath "/usr/share/zoneinfo") (subpath "/private/var/db/timezone"))
(allow file-read* file-map-executable (literal (param "TOOL")) (subpath "/usr/lib") (subpath "/System/Library"))
(allow file-read* (subpath (param "DIR")) (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))
(allow file-read-metadata (literal "/dev") (path-ancestors (param "DIR")))
(allow file-write* (subpath (param "DIR")))
(allow file-write-data (literal "/dev/null"))
(allow sysctl-read)
(allow signal (target self))
(allow network-outbound (remote tcp4 "localhost:${port}"))`;

function javaProfile(port){
  return `(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-exec (literal (param "TOOL")))
(allow file-read* file-map-executable (subpath (param "JDK")) (subpath "/usr/lib") (subpath "/System/Library")
  (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))
(allow file-read* (subpath (param "DIR")))
(allow file-write* (subpath (param "OUTPUT")))
(allow sysctl-read)
(allow signal (target self))
(allow file-read-metadata (literal "/dev") (path-ancestors (param "JDK")) (path-ancestors (param "DIR")))
(allow file-write-data (literal "/dev/null"))
${port?`(allow network-bind network-inbound (local tcp4 "localhost:${port}"))`:''}`;
}

// 文件策略再限制到 Java 专用临时数据目录，服务只接受回环连接，无主动外连权限。
function policy(port){
  return `grant {
    permission java.util.PropertyPermission "*", "read";
    permission java.lang.RuntimePermission "getenv.*";
    permission java.lang.RuntimePermission "modifyThread";
    permission java.lang.RuntimePermission "shutdownHooks";
    permission java.lang.RuntimePermission "accessUserInformation";
    permission java.io.FilePermission "\${user.dir}", "read,write";
    permission java.io.FilePermission "\${user.dir}/-", "read,write,delete";
    permission java.net.SocketPermission "localhost:${port}", "listen";
    permission java.net.SocketPermission "127.0.0.1:*", "accept";
};`;
}

function javaTool(ctx,name,args,port){
  const {jdk,server,classes,data}=ctx,out=port?data:classes;
  const flags=['-XX:-UsePerfData','-XX:+DisableAttachMechanism','-XX:ActiveProcessorCount=2','-Xmx192m',
    '-Duser.home='+out,'-Djava.io.tmpdir='+out,'-Djava.net.preferIPv4Stack=true'];
  const opts=port?{server:true,limit:64*1024,timeout:30000,
    env:{STEER_BIND_HOST:host,STEER_PORT:String(port),STEER_DATA_DIR:data}}:{};
  return isolate(ctx,javaProfile(port),join(jdk,'bin',name),
    [...flags.map(f=>port?f:'-J'+f),...args],port?data:server,{JDK:jdk,DIR:server,OUTPUT:out},opts);
}

// 与候选包使用同一入口约定。在系统沙箱里直接编译主源码和查找 main，不运行仓内构建逻辑。
async function buildJava(ctx,sources){
  const {classes}=ctx;
  const compiled=await javaTool(ctx,'javac',['--release','21','-proc:none','-encoding','UTF-8',
    '-classpath',classes,'-d',classes,...sources]).done;
  if(compiled.missing)return unavailable();
  if(!compiled.ok)return fix('服务联调编译失败，请先通过 Java 21 主源码检查。');
  const names=manifest(classes).filter(f=>/^[\w$/]+\.class$/.test(f.name))
    .map(f=>f.name.slice(0,-6).replaceAll('/','.'));
  if(names.length){
    const info=await javaTool(ctx,'javap',['-public','-classpath',classes,...names]).done;
    if(info.missing)return unavailable();
    const mains=info.stdout.split('Compiled from ').filter(s=>s.includes('public static void main(java.lang.String[])'))
      .map(s=>/\b(?:class|enum|interface) ([\w.$]+)/.exec(s)?.[1]).filter(name=>names.includes(name));
    if(info.ok&&mains.length===1)return {main:mains[0]};
  }
  return fix('联调服务需要唯一的 public static void main(String[]) 入口。');
}

async function buildSwift(ctx,sources){
  const {swift,tool}=ctx;
  const result=await isolate(ctx,swiftCompiler,'/usr/bin/xcrun',['swiftc','-parse-as-library',
    '-module-cache-path',join(swift,'ModuleCache'),'-module-name','SteerPair',...sources,'-o',tool],
    swift,{DIR:swift},{timeout:60000}).done;
  if(result.missing||/xcrun: error: unable to find utility/.test(result.error))return unavailable();
  if(!result.ok){
    const where=/\b(Integration|Source\d{1,3})\.swift:(\d{1,7}):(\d{1,6}): error:/.exec(result.error);
    const line=where?where[1]+'.swift 第 '+where[2]+' 行，Source 编号按首行顺序从 1 开始。':'';
    return fix('Swift 联调编译未通过。'+line+'请核对入口 @main、Sources 和 macOS Foundation 兼容性。');
  }
  return {};
}

async function listen(server){
  return new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,host,()=>resolve(server.address().port));
  });
}

// 校验监听者的进程号、端口和绑定地址。服务启动慢时只查当前子进程，不向未知服务试发请求。
async function ownsPort(ctx,service,port){
  for(let i=0;i<18&&service.alive();i++){
    const info=await launch(ctx,'/usr/sbin/lsof',['-nP','-a','-p',String(service.pid),
      '-iTCP:'+port,'-sTCP:LISTEN','-Fn'],ctx.server,{timeout:1200}).done;
    if(info.missing)return unavailable();
    const bindings=info.stdout.split('\n').filter(line=>line.startsWith('n'));
    if(bindings.length){
      if(info.ok&&bindings.length===1&&bindings[0]==='n'+host+':'+port)return;
      break;
    }
    await wait(120,undefined,{signal:ctx.signal});
  }
  return fix('未确认 Java 子进程仅监听 127.0.0.1 和 STEER_PORT 指定的端口。');
}

// 只保留双向通信标志和能识别的状态码，不保留请求、正文、启动行或密钥。
async function relay(target,service){
  const sockets=new Set();
  const codes=[];
  let exchanged=false;
  const server=createServer(client=>{
    if(!service.alive()){client.destroy();return;}
    const peer=createConnection({host,port:target});
    for(const socket of [client,peer]){
      sockets.add(socket);
      socket.on('error',()=>socket.destroy());
      socket.once('close',()=>sockets.delete(socket));
    }
    let sent=false;
    client.once('data',()=>{sent=true;});
    peer.on('data',chunk=>{
      if(!sent)return;
      exchanged=true;
      const code=/^HTTP\/1\.[01] ([1-5]\d\d) /.exec(chunk.toString('latin1',0,13))?.[1];
      if(code&&codes.length<20)codes.push(code);
    });
    client.pipe(peer).pipe(client);
    client.once('close',()=>peer.destroy());
    peer.once('close',()=>client.end());
  });
  server.maxConnections=16;
  const port=await listen(server);
  return {port,verified:()=>exchanged,observed:()=>codes.length?' 观测到 HTTP 状态 '+codes.join('、')+'。':'',close(){
    for(const socket of sockets)socket.destroy();
    return new Promise(resolve=>server.close(resolve));
  }};
}

async function exercise(ctx,main){
  const reserved=createServer(socket=>socket.destroy());
  const port=await listen(reserved);
  const rules=join(ctx.server,'server.policy');
  try{await writeFile(rules,policy(port),{flag:'wx',mode:0o400});}
  finally{await new Promise(resolve=>reserved.close(resolve));}
  const service=javaTool(ctx,'java',['--limit-modules','java.se,jdk.httpserver','-Djava.security.manager',
    '-Djava.security.policy=='+rules,'-cp',ctx.classes,main],port);
  let bridge,client,timer;
  try{
    const input=await Promise.race([service.started,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),8000);})]);
    if(!input||!service.alive())return fix('请确认服务能启动并在 8 秒内向标准输出写入两行启动信息。');
    const issue=await ownsPort(ctx,service,port);
    if(issue)return issue;
    bridge=await relay(port,service);
    client=isolate(ctx,swiftClient(bridge.port),ctx.tool,['http://'+host+':'+bridge.port],
      ctx.client,{DIR:ctx.client,BIN:ctx.swift},{input,timeout:16000,limit:64*1024});
    const result=await Promise.race([client.done,service.done.then(()=>null)]);
    if(result?.missing)return unavailable();
    if(!result||!service.alive())return fix('联调过程中服务提前退出或输出超限。');
    if(!result.ok)return fix('Swift 客户端请求或断言失败、超时或输出超限。请逐步对照 HTTP 状态与测试顺序，同时排查本机请求构造（如 GET 携带正文）、重读时临时标识与业务值的区别、重试是否复用原写入参数。'+bridge.observed());
    if(!result.stdout.split(/\r?\n/).includes('STEER_PAIR_OK'))return fix('客户端未单独输出 STEER_PAIR_OK。');
    if(!bridge.verified())return fix('未观测到客户端与本轮 Java 服务之间的双向数据，请实际请求并校验结果。');
    return {status:'pass',summary:'已用仓内 Swift 源码联调 Java 21 服务，检测到双向回环通信，客户端测试通过。'+bridge.observed()};
  }finally{
    clearTimeout(timer);
    client?.stop();
    service.stop();
    await Promise.all([client?.done,service.done,bridge?.close()]);
  }
}

export async function checkPair({java,ios,signal}){
  if(signal?.aborted)return cancelled();
  if(process.platform!=='darwin')return unavailable();
  const timeout=AbortSignal.timeout(90000);
  const stop=signal?AbortSignal.any([signal,timeout]):timeout;
  let dir;
  try{
    dir=await mkdtemp('/private/tmp/steer-pair-');
    const jvm=await launch({signal:stop},'/usr/libexec/java_home',['-F','-v','21'],dir,
      {timeout:3000,env:{CFFIXED_USER_HOME:undefined}}).done;
    stop.throwIfAborted();
    if(!jvm.ok)return unavailable();
    const jdk=await realpath(jvm.stdout.trim());
    if(!jdk.endsWith('/Contents/Home')||!/^JAVA_VERSION="21(?:\.|")/m.test(await readFile(join(jdk,'release'),'utf8')))
      return unavailable();
    const swift=join(dir,'swift'),server=join(dir,'server'),client=join(dir,'client');
    const ctx={jdk,swift,server,client,signal:stop,classes:join(server,'classes'),data:join(server,'data'),
      tool:join(swift,'Pair')};
    for(const path of [swift,server,client,ctx.classes,ctx.data])await mkdir(path,{mode:0o700});
    const clientFiles=await stageSwift(ios,swift).catch(()=>null);
    if(!clientFiles)return fix('需要 tests/Integration.swift，首行 // Sources: 后列出仓内非测试 Swift 源文件相对路径。');
    const serviceFiles=await stageJava(java,server).catch(()=>null);
    if(!serviceFiles)return fix('请检查服务 src/main/java 主源码、大小和路径，避免链接。');
    const builds=await Promise.allSettled([buildJava(ctx,serviceFiles),buildSwift(ctx,clientFiles)]);
    stop.throwIfAborted();
    for(const result of builds){
      if(result.status==='rejected')throw result.reason;
      if(result.value.status)return result.value;
    }
    const result=await exercise(ctx,builds[0].value.main);
    stop.throwIfAborted();
    return result;
  }catch{
    if(signal?.aborted)return cancelled();
    if(timeout.aborted)return fix('隔离联调超时，检查服务启动、请求和退出逻辑。');
    return unavailable();
  }finally{
    if(dir)await rm(dir,{recursive:true,force:true,maxRetries:2});
  }
}
