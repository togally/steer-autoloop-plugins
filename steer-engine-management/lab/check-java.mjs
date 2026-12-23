import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {lstat,mkdir,mkdtemp,open,opendir,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {basename,dirname,isAbsolute,join} from 'node:path';

const skip=summary=>({status:'skip',summary});
const fix=summary=>({status:'fix',summary:summary.slice(0,1600)});
const cancelled=()=>skip('已取消 Java 检查。');
const mainDir='src/main/java',testDir='src/test/java',smoke=testDir+'/SmokeTest.java';
const sandbox='/usr/bin/sandbox-exec';
const language={LANG:'en_US.UTF-8',LC_ALL:'en_US.UTF-8'};

// 不运行仓内构建脚本，不传递 Worker 的环境、输入流或凭据。等子进程结束后再清理目录。
function run(file,args,cwd,env,signal,timeout){
  return new Promise(resolve=>{
    if(signal?.aborted)return resolve({cancelled:true});
    const child=execFile(file,args,{cwd,env,timeout,killSignal:'SIGKILL',maxBuffer:64*1024},(error,stdout,stderr)=>{
      signal?.removeEventListener('abort',stop);
      resolve({ok:!error,stdout,stderr,cancelled:signal?.aborted,
        timeout:error?.killed,overflow:error?.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER'});
    });
    const stop=()=>child.kill('SIGKILL');
    child.stdin?.end();
    signal?.addEventListener('abort',stop,{once:true});
  });
}

async function findJdk(dir,signal){
  const result=await run('/usr/libexec/java_home',['-F','-v','21'],dir,language,signal,3000);
  if(!result.ok)return;
  const home=await realpath(result.stdout.trim());
  if(!home.endsWith('/Contents/Home'))return;
  const release=await readFile(join(home,'release'),'utf8');
  if(!/^JAVA_VERSION="21(?:\.|")/m.test(release))return;
  for(const name of ['java','javac']){
    const file=join(home,'bin',name);
    if(await realpath(file)!==file||!(await lstat(file)).isFile())return;
  }
  return home;
}

// 只复制独立的 Java 普通文件。对路径各层及已打开的句柄都进行检查。
async function copySources(cwd,dir,signal){
  if(!isAbsolute(cwd)||!(await lstat(cwd)).isDirectory())throw Error();
  const root=await realpath(cwd),sources=[];
  let budget=8*1024*1024,count=0;
  async function walk(relative,depth){
    signal?.throwIfAborted();
    const folder=join(root,relative);
    if(depth>16||await realpath(folder)!==folder)throw Error();
    for await(const entry of await opendir(folder)){
      signal?.throwIfAborted();
      if(++count>1000||entry.isSymbolicLink())throw Error();
      const name=join(relative,entry.name);
      if(!entry.isDirectory()&&!name.endsWith('.java'))continue;
      if(name.length>240||!/^[-.\p{L}\p{N}_$]+$/u.test(entry.name)||entry.name.startsWith('.'))throw Error();
      if(entry.isDirectory()){
        await walk(name,depth+1);
        continue;
      }
      const file=join(root,name),dest=join(dir,name);
      const before=await lstat(file);
      if(!before.isFile()||before.nlink!==1||before.size>Math.min(budget,512*1024)||await realpath(file)!==file)
        throw Error();
      const fd=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try{
        const stat=await fd.stat();
        if(stat.ino!==before.ino||stat.dev!==before.dev||stat.nlink!==1||stat.size!==before.size)throw Error();
        const data=Buffer.alloc(stat.size+1);
        if((await fd.read(data)).bytesRead!==stat.size)throw Error();
        await mkdir(dirname(dest),{recursive:true,mode:0o700});
        await writeFile(dest,data.subarray(0,stat.size),{flag:'wx',mode:0o600});
        budget-=stat.size;
        sources.push(name);
      }finally{await fd.close();}
    }
  }
  for(const relative of [mainDir,testDir]){
    try{await lstat(join(root,relative));}catch(error){if(error.code==='ENOENT')continue;throw error;}
    await walk(relative,0);
  }
  return sources.sort();
}

function testPort(){
  return new Promise((resolve,reject)=>{
    const server=createServer(socket=>socket.destroy());
    server.once('error',reject);
    server.listen(0,'127.0.0.1',()=>{
      const port=server.address().port;
      server.close(error=>error?reject(error):resolve(port));
    });
  });
}

// 默认拒绝。编译阶段无网络，测试阶段只允许一个临时 TCP 端口，禁止派生进程。
function profile(port){
  return `(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-exec (literal (param "TOOL")))
(allow file-read* file-map-executable (subpath (param "JDK")) (subpath "/usr/lib") (subpath "/System/Library"))
(allow file-read* (subpath (param "DIR")) (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))
(allow file-read-metadata (literal "/dev") (path-ancestors (param "JDK")) (path-ancestors (param "DIR")))
(allow file-write* (subpath (param "OUTPUT")))
(allow file-write-data (literal "/dev/null"))
(allow sysctl-read)
(allow signal (target self))
${port?`(allow network-bind network-inbound (local tcp4 "localhost:${port}"))
(allow network-outbound (remote tcp4 "localhost:${port}"))`:''}`;
}

// macOS 对本地绑定主要检查端口。JDK 21 再限制接收方的对端地址，策略文件本身只读。
// 独立 JVM 不承载其他作业。线程池关闭和沙箱临时文件收紧权限需要对应的运行时权限。
// 文件读写、端口和禁止派生进程等边界仍由下层沙箱及下面的具体路径控制。
function policy(port){
  return `grant {
    permission java.util.PropertyPermission "*", "read";
    permission java.lang.RuntimePermission "getenv.*";
    permission java.lang.RuntimePermission "modifyThread";
    permission java.lang.RuntimePermission "accessUserInformation";
    permission java.io.FilePermission "\${user.dir}", "read";
    permission java.io.FilePermission "\${user.dir}/-", "read,write,delete";
    permission java.net.SocketPermission "localhost:${port}", "listen";
    permission java.net.SocketPermission "127.0.0.1:${port}", "connect";
    permission java.net.SocketPermission "127.0.0.1:*", "accept";
    permission java.net.URLPermission "http://127.0.0.1:${port}/-", "*:*";
    permission java.net.URLPermission "https://127.0.0.1:${port}/-", "*:*";
};`;
}

function isolated({home,dir,signal},name,args,port){
  const tool=join(home,'bin',name),out=join(dir,port?'scratch':'classes');
  const flags=['-XX:-UsePerfData','-XX:+DisableAttachMechanism','-XX:ActiveProcessorCount=2','-Xmx192m',
    '-Duser.home='+out,'-Djava.io.tmpdir='+out,'-Djava.net.preferIPv4Stack=true'];
  const command=['-D','TOOL='+tool,'-D','JDK='+home,'-D','DIR='+dir,'-D','OUTPUT='+out,'-p',profile(port),tool];
  const env={...language,HOME:out,TMPDIR:out};
  if(port)env.STEER_TEST_PORT=String(port);
  return run(sandbox,[...command,...flags.map(flag=>name==='java'?flag:'-J'+flag),...args],
    port?out:dir,env,signal,port?10000:15000);
}

// 只回传已知文件、位置和编译器诊断码，不转发源码、标识符、异常消息或任意程序输出。
function location(file,line,sources){
  if(!sources.some(name=>basename(name)===file)||!/^[\p{L}_$][\p{L}\p{N}_$]{0,47}\.java$/u.test(file)||
      /token|passwd|password|secret|credential|gh[pousr]_|AKIA/i.test(file))return '源文件第 '+line+' 行';
  return file+':'+line;
}

const diagnoses=new Map([
  ['cant.resolve','找不到符号'],['cant.resolve.location','找不到符号'],
  ['cant.resolve.location.args','方法不存在或参数不匹配'],['cant.apply.symbol','调用参数不匹配'],
  ['prob.found.req','类型不匹配'],['doesnt.exist','包不存在'],['expected','缺少语法符号'],
  ['illegal.start.of.expr','表达式起始位置错误'],['premature.eof','源码未完整结束'],
  ['missing.ret.stmt','缺少返回语句'],['unreported.exception.need.to.catch.or.throw','异常未捕获或声明']
]);
function compileErrors(stderr,sources){
  const details=[];
  for(const row of stderr.split('\n')){
    const match=/^([^/\\:]+\.java):(\d+):(\d+): compiler\.err\.([a-z0-9.]+)(?:$|:)/.exec(row);
    if(!match)continue;
    const [,file,line,column,code]=match;
    const cause=/compiler\.misc\.([a-z0-9.]+)/.exec(row)?.[1];
    const at=location(file,line,sources)+':'+column;
    const expected=/compiler\.err\.expected: ('[;(){}\[\],.]')$/.exec(row)?.[1];
    const title=diagnoses.get(code)||'编译错误';
    const reason=cause&&cause!=='location'?', '+cause:'';
    details.push(at+' '+title+(expected?' '+expected:'')+' ['+code+reason+']');
    if(details.length>=12)break;
  }
  return fix('Java 21 编译失败。'+(details.join('\n')||'请检查 UTF-8 源码、类名和依赖。'));
}
function testFailure(stderr,sources){
  const frames=stderr.matchAll(/\(([^()\n/\\:]+\.java):(\d{1,6})\)/g);
  const chain=Array.from(frames).filter(f=>sources.some(name=>basename(name)===f[1]))
    .slice(0,4).map(f=>location(f[1],f[2],sources));
  const at=chain.length?chain[0]+' ':'';
  const kind=/\b(AssertionError|AccessControlException|NullPointerException|IllegalArgumentException|IOException)\b/
    .exec(stderr)?.[1];
  const callers=chain.length>1?' 调用位置 '+chain.slice(1).join('、'):'';
  // 响应原文可能含凭据和个人数据，仅回传测试声明的两项 HTTP 状态码。
  const status=/\bAssertionError:\s*expected (?:HTTP )?([1-5]\d\d), got (?:HTTP )?([1-5]\d\d)(?=[:\s]|$)/i.exec(stderr);
  const expected=status?' HTTP 状态断言预期 '+status[1]+'，实际 '+status[2]+'。':'';
  const result=fix('SmokeTest 未通过。'+at+(kind||'请检查默认包 public static void main、测试断言和退出状态。')+callers+expected);
  if(kind==='AssertionError')result.assertionFailed=true;
  return result;
}

// 服务把异常转成 5xx 时只返回 JVM 异常类型与已知源码文件，不转发日志、参数或异常原文。
async function lineAt(context,frame){
  if(!frame)return '';
  const [,method,descriptor,type,offset]=frame;
  if(!/^[a-zA-Z_$][\w$]*(?:\/[\w$]+)*$/.test(type))return '';
  const info=await isolated(context,'javap',['-p','-s','-l','-classpath',join(context.dir,'classes'),type.replaceAll('/','.')]);
  if(!info.ok)return '';
  for(const block of info.stdout.split(/\r?\n\s*\r?\n/)){
    if(!block.includes(' '+method+'(')||!block.includes('descriptor: '+descriptor+'\n'))continue;
    const line=[...block.matchAll(/line (\d{1,6}): (\d+)/g)].filter(m=>Number(m[2])<=Number(offset)).at(-1);
    if(line)return ':'+line[1];
  }
  return '';
}
async function runtimeFailure(context,sources){
  const {dir}=context;
  let trace;
  try{
    trace=await open(join(dir,'scratch','exceptions.log'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const info=await trace.stat();
    if(!info.isFile()||info.nlink!==1||info.size>2*1024*1024)return '';
    const log=await trace.readFile('utf8');
    let match,frame;
    for(const m of log.matchAll(/Exception <a 'java\/lang\/(NullPointerException|IllegalStateException|ArithmeticException|ClassCastException|NumberFormatException|IndexOutOfBoundsException)'[^\r\n]{0,300}\r?\n thrown in [^\r\n]{1,500} in '(?:[\w$]+\/)*([\w]+)(?:\$[\w$]+)?'>/g)){
      const file=m[2]+'.java';
      if(!sources.some(s=>s.startsWith(mainDir+'/')&&basename(s)===file)||!location(file,'0',sources).startsWith(file+':'))continue;
      // 同一个异常沿调用栈传播，保留首个项目栈帧。
      if(match&&match[1]===m[1])continue;
      match=m;
      frame=/'([\w$]+)' '(\([^']{0,320})' in '([\w$/]+)'>\r?\n at bci (\d{1,6})\b/.exec(log.slice(m.index,m.index+m[0].length+60));
    }
    if(!match)return '';
    const place=match[2]+'.java'+await lineAt(context,frame);
    const advice=match[1]==='NullPointerException'?'注意三元表达式混用可空包装类型和基本类型时，赋值前就可能自动拆箱，后面判空已太迟。':'请检查异常映射前的调用。';
    return ' 本次运行在 '+place+' 观测到 '+match[1]+'。'+advice;
  }catch{return '';}
  finally{await trace?.close().catch(()=>{});}
}

export async function checkJava({cwd,signal}){
  if(signal?.aborted)return cancelled();
  if(process.platform!=='darwin')return skip('本机没有可用的 macOS 隔离环境，未执行 Java 检查。');
  let dir;
  try{
    dir=await mkdtemp('/private/tmp/steer-lab-java-');
    const home=await findJdk(dir,signal).catch(()=>null);
    if(signal?.aborted)return cancelled();
    if(!home)return skip('未找到 JDK 21，未执行 Java 检查。');
    const context={home,dir,signal};
    const classes=join(dir,'classes');
    await mkdir(classes,{mode:0o700});
    await mkdir(join(dir,'scratch'),{mode:0o700});
    const ready=await isolated(context,'javac',['-version']);
    if(signal?.aborted)return cancelled();
    if(!ready.ok)return skip('无法在系统沙箱中启动 javac，未执行 Java 检查。');
    const sources=await copySources(cwd,dir,signal).catch(()=>null);
    if(signal?.aborted)return cancelled();
    if(!sources)return fix('Java 源目录无效，检查文件大小、路径、链接和文件类型后重试。');
    // 先独立编译服务，避免依赖测试辅助类的服务被误报通过。
    for(const base of [mainDir,testDir]){
      const batch=sources.filter(name=>name.startsWith(base+'/'));
      if(!batch.length)return fix('缺少 src/main/java 下的 Java 源文件。');
      const compile=await isolated(context,'javac',['--release','21','-encoding','UTF-8','-proc:none',
        '-XDrawDiagnostics','-Xmaxerrs','12','-classpath',classes,'-d',classes,...batch]);
      if(compile.cancelled)return cancelled();
      if(compile.timeout||compile.overflow)return fix('Java 编译超时或输出过多，请精简源码。');
      if(!compile.ok)return compileErrors(compile.stderr,sources);
      if(!sources.includes(smoke))return fix('服务编译通过，请补充默认包 src/test/java/SmokeTest.java 测试入口。');
      if(base===mainDir&&await lstat(join(classes,'SmokeTest.class')).catch(()=>null))
        return fix('默认包 SmokeTest 只能来自 src/test/java/SmokeTest.java。');
    }
    const port=await testPort();
    const rules=join(dir,'test.policy');
    await writeFile(rules,policy(port),{flag:'wx',mode:0o600});
    const test=await isolated(context,'java',['--limit-modules','java.se,jdk.httpserver','-Djava.security.manager',
      '-Djava.security.policy=='+rules,'-Xlog:exceptions=info:file=exceptions.log:none:filesize=1M,filecount=1',
      '-ea','-cp',classes,'SmokeTest'],port);
    if(test.cancelled)return cancelled();
    if(test.overflow)return fix('SmokeTest 输出过多，请精简日志。');
    // 存活的服务线程可能把主线程的断言失败掩盖为超时，优先提供原始失败位置。
    if(test.timeout&&/Exception in thread "main"/.test(test.stderr)){
      const failure=testFailure(test.stderr,sources);
      return fix(failure.summary+' 主线程已出错，随后进程未退出，请一并检查清理逻辑。');
    }
    if(test.timeout)return fix('SmokeTest 超时，请检查阻塞，确保测试结束时关闭服务、执行器和线程池。');
    if(!test.ok){
      const failure=testFailure(test.stderr,sources);
      if(test.stderr.includes('java.net.SocketPermission'))
        return fix(failure.summary+' 测试仅能用 127.0.0.1 与环境变量 STEER_TEST_PORT 指定的端口，不能传 0 或另选端口。');
      if(/实际 5\d\d。/.test(failure.summary))failure.summary+=await runtimeFailure(context,sources);
      return failure;
    }
    return {status:'pass',summary:'Java 21 隔离编译通过，已开启断言运行 SmokeTest，进程正常退出。'};
  }catch{
    return signal?.aborted?cancelled():skip('无法准备 Java 隔离环境，未完成检查。');
  }finally{
    if(dir)await rm(dir,{recursive:true,force:true,maxRetries:2}).catch(()=>{});
  }
}
