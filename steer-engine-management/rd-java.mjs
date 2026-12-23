// 受信任的协调器只传仓库目录。构建命令、镜像、依赖和临时数据库均不接受任务参数。
import {execFile} from 'node:child_process';
import {migrationConflict} from './rd-migrations.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {constants,existsSync} from 'node:fs';
import {lstat,mkdir,mkdtemp,open,opendir,realpath,rm,stat,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {isAbsolute,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';

const run=promisify(execFile);
const HOME=homedir();
const env={HOME,PATH:'/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin',LANG:'C',COPYFILE_DISABLE:'1'};
const tools=join(HOME,'.agent-autoloop','steer-node','rd-tools');
const cache=join(tools,'m2','repository');
const maven=join(tools,'apache-maven-3.9.12');
const images=['postgres:18','maven:3.9-eclipse-temurin-21'];
const trustedCli=process.platform!=='win32'&&['/usr/local/bin/docker','/opt/homebrew/bin/docker','/usr/bin/docker'].find(path=>existsSync(path));
const common=['--pull=never','--rm','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges',
  '--log-driver=none','--ulimit','nofile=1024:1024','--entrypoint','/usr/bin/timeout'];
const MiB=1024*1024;
// 正式验收包含完整集成测试。复制源码、核对迁移、起库和运行 Maven 共用一次时限。
export const javaCheckSeconds=15*60;
const failure=(code,summary)=>({ok:false,code,summary});
const busy=failure('BUSY','隔离数据库仍被其他验收占用，本次未执行，不计入验收次数。');
const cancelled=failure('CANCELLED','Java 验收已取消');
const invalid=failure('SOURCE','请使用独立仓库目录并检查链接、特殊文件和源码大小');
const missing=failure('CACHE','离线 Maven 依赖不全，请补齐节点的公共依赖缓存');
const dockerFailure=failure('DOCKER','请检查本机 Docker 连接及已缓存的 Maven 3.9 / JDK 21 和 PostgreSQL 18 镜像');
let running=false;

// 本进程按先来先服务分配验收器。等待中的请求不复制代码、不启动容器。
const waiting=new Set();
let occupied=false;
function acquire(signal){
  if(signal.aborted||waiting.size>=16)return false;
  if(!occupied){
    occupied=true;
    return true;
  }
  return new Promise(resolve=>{
    const cancel=()=>{waiting.delete(grant);resolve(false);};
    const grant=()=>{signal.removeEventListener('abort',cancel);resolve(true);};
    waiting.add(grant);
    signal.addEventListener('abort',cancel,{once:true});
  });
}

// 排队与实测分开计时。其他进程仍靠同名容器互斥，绝不接入或回收对方的数据库。
export async function withJavaSlot(runCheck,signal,waitMs){
  const queue=AbortSignal.any([signal,AbortSignal.timeout(waitMs)]);
  const stopped=()=>signal.aborted?cancelled:busy;
  if(!await acquire(queue))return stopped();
  try{
    let pause=350;
    while(!queue.aborted){
      const result=await runCheck();
      if(signal.aborted)return cancelled;
      if(result?.code!=='BUSY')return result;
      try{await delay(pause,null,{signal:queue});}catch{break;}
      pause=Math.min(pause*2,3000);
    }
    return stopped();
  }finally{
    // 直到上一轮清理完毕才交给下一个任务，排队超时不会打断已启动的验收。
    const next=waiting.values().next().value;
    if(next){waiting.delete(next);next();}
    else occupied=false;
  }
}

// 只保留可核验的测试标识和方法行区间。每次隔离构建独立索引，不缓存源码或日志。
const ranges=new WeakMap();
export function indexTestMethods(methods,path,bytes){
  const type=path.match(/(?:^|\/)src\/test\/java\/(?:[^/]+\/)*([A-Za-z][A-Za-z0-9_]{0,63})\.java$/)?.[1];
  if(!type||bytes.length>MiB)return;
  const locations=ranges.get(methods)??new Map();
  ranges.set(methods,locations);
  // 屏蔽注释和字面量中的伪方法与括号，保留换行。仅为明确的同名顶层类方法记录行号。
  const source=bytes.toString('utf8').replace(/\r\n?/g,'\n');
  const clean=source.replace(/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"""[\s\S]*?(?:"""|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
    text=>text.replace(/[^\n]/g,' '));
  const pkg=clean.match(/\bpackage\s+([\w.]+)\s*;/)?.[1];
  const qualified=pkg?pkg+'.'+type:type;
  const simple=!/\\u+[a-fA-F0-9]{4}|\\"""/.test(source);
  let depth=0,line=1,owner=false,method;
  for(const [token,klass,name] of clean.matchAll(/\n|[{};]|\bclass[ \t]+([\w$]+)|\bvoid[ \t]+([A-Za-z_]\w{0,159})[ \t]*\(/g)){
    if(token==='\n'){line++;continue;}
    if(klass&&depth===0)owner=klass===type;
    if(name){
      const id=type+'.'+name;
      if(/gh[pousr]_|github_pat_|xox[baprs]_|AKIA|ASIA|password|secret|credential|api_?key|private_?key|bearer_|token_|[a-f0-9]{20}|[0-9]{12}/i.test(id))continue;
      // 不同模块的同名方法、重载或嵌套类无法由简名唯一定位。
      if(methods.has(id)){locations.delete(id);continue;}
      if(methods.size>=8192)continue;
      methods.add(id);
      if(simple&&depth===1&&owner)method={id,qualified};
    }
    if(token==='{'){
      if(++depth===2&&method)method.start=line;
    }else if(token==='}'){
      if(--depth===1&&method?.start){
        method.end=line;
        locations.set(method.id,method);
        method=undefined;
      }
      if(depth===0)owner=false;
    }else if(token===';'&&depth===1)method=undefined;
  }
}

// 只打包普通文件。不挂载仓库、用户目录或 Docker 套接字，也不在宿主机执行仓库脚本。
async function source(dir,scratch,signal){
  if(typeof dir!=='string'||!isAbsolute(dir)||resolve(dir)==='/'||await realpath(dir)!==resolve(dir)) throw invalid;
  const repo=resolve(dir);
  if([HOME,tools,scratch].some(path=>path===repo||path.startsWith(repo+'/'))) throw invalid;
  const root=join(scratch,'source');
  const files=new Map(),methods=new Set();
  let bytes=0, entries=0, hasPom=false, platform=false, steer=false;
  async function visit(path,relative,depth){
    if(depth>40||await realpath(path)!==path) throw invalid;
    await mkdir(join(root,relative),{mode:0o700});
    for await(const entry of await opendir(path)){
      signal.throwIfAborted();
      if(++entries>16000||/[\x00-\x1f\x7f\\]/.test(entry.name)) throw invalid;
      if(entry.name.startsWith('.')||['target','node_modules','dist','coverage'].includes(entry.name)) continue;
      const from=join(path,entry.name), name=join(relative,entry.name);
      if(entry.isDirectory()){await visit(from,name,depth+1);continue;}
      if(!entry.isFile()) throw invalid;
      const before=await lstat(from);
      if(!before.isFile()||before.nlink!==1||await realpath(from)!==from)throw invalid;
      const file=await open(from,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try{
        const info=await file.stat();
        if(!info.isFile()||info.nlink!==1||info.dev!==before.dev||info.ino!==before.ino||info.size>16*MiB||(bytes+=info.size)>96*MiB||
            await realpath(from)!==from) throw invalid;
        const data=Buffer.alloc(info.size);
        if((await file.read(data)).bytesRead!==info.size)throw invalid;
        const after=await lstat(from);
        if(after.size!==info.size||after.dev!==info.dev||after.ino!==info.ino||after.nlink!==1||
            after.ctimeMs!==info.ctimeMs||await realpath(from)!==from)throw invalid;
        if(name==='pom.xml'){
          hasPom=true;
          steer=data.includes('<artifactId>steer</artifactId>');
        }
        if(name==='platform/pom.xml') platform=true;
        indexTestMethods(methods,name,data);
        await writeFile(join(root,name),data,{mode:0o600,flag:'wx'});
        files.set(name,createHash('sha256').update(data).digest('hex'));
      }finally{await file.close();}
    }
  }
  await visit(repo,'',0);
  if(!hasPom) throw failure('NO_POM','仓库根目录缺少 pom.xml，无法运行 Maven 验收');
  const {stdout}=await run('/usr/bin/tar',['-cf','-','-C',root,'.'],
    {env,cwd:'/',signal,timeout:20000,maxBuffer:128*MiB,encoding:'buffer'});
  return {archive:stdout,files,methods,steer:platform&&steer};
}

// 仅读取本机上下文的 Unix 套接字。执行容器时使用空的 CLI 配置，防止自动注入宿主代理和仓库凭据。
async function localDocker(scratch,signal){
  if(!trustedCli) throw dockerFailure;
  const {stdout}=await run(trustedCli,['context','inspect','--format','{{.Endpoints.docker.Host}}'],
    {env,cwd:'/',signal,timeout:5000,maxBuffer:4096});
  const endpoint=stdout.trim();
  if(!/^unix:\/\/\/[^\x00-\x1f]+$/.test(endpoint)||!(await stat(endpoint.slice(7))).isSocket()) throw dockerFailure;
  const config=join(scratch,'docker');
  await mkdir(config,{mode:0o700});
  const base=['--host',endpoint,'--config',config];
  return (args,{cleanup=false,timeout=10000,input}={})=>{
    const result=run(trustedCli,[...base,...args],{env,cwd:'/',timeout,maxBuffer:2*MiB,killSignal:'SIGKILL',
      signal:cleanup?undefined:signal});
    result.child.stdin.on('error',()=>{});
    result.child.stdin.end(input);
    return result;
  };
}

const database=[
  'initdb -D /var/lib/postgresql/data -U steertest --no-sync --auth=trust --encoding=UTF8 --locale=C',
  'exec postgres -D /var/lib/postgresql/data -F -c listen_addresses=127.0.0.1 -c unix_socket_directories=/tmp',
].join('\n');

// 编译并执行一次真实的 JDBC 查询，避免只检查命令是否存在。测试口只存在于该任务的回环网络中。
const verify=[
  'mkdir -p /tmp/home /tmp/project',
  'cd /tmp',
  'set -- /cache/org/apache/maven/plugins/maven-compiler-plugin/*/maven-compiler-plugin-[0-9]*.jar',
  'test -f "$1" || exit 40',
  'maven=mvn',
  'if test -d /opt/rd-maven; then maven=/opt/rd-maven/bin/mvn; fi',
  '"$maven" -v | grep -q "Apache Maven 3.9" || exit 41',
  "cat > Readiness.java <<'JAVA'",
  'import java.sql.DriverManager;',
  'import java.sql.SQLException;',
  '/** 在任务隔离网络中验证 JDK 与 PostgreSQL 是否可用。 */',
  'public final class Readiness {',
  '    public static void main(String[] args) throws SQLException {',
  '        try (var connection = DriverManager.getConnection(System.getenv("STEER_TEST_POSTGRES_URL"), "steertest", "");',
  '             var statement = connection.createStatement();',
  '             var result = statement.executeQuery("SELECT 1")) {',
  '            if (!result.next() || result.getInt(1) != 1) {',
  '                throw new IllegalStateException("测试数据库不可用");',
  '            }',
  '        }',
  '    }',
  '}',
  'JAVA',
  'javac --release 21 Readiness.java || exit 41',
  'set -- /cache/org/postgresql/postgresql/*/postgresql-[0-9]*[0-9].jar',
  'test -f "$1" || exit 40',
  'for n in 1 2 3 4 5 6 7 8 9 10; do',
  '  if java -cp ".:$1" Readiness; then break; fi',
  '  test "$n" != 10 || exit 42',
  '  sleep 0.4',
  'done',
].join('\n');

function build(steer){
  return [
    'cp -R /cache /tmp/m2 || exit 40',
    'cd /tmp/project',
    'tar --no-same-owner --no-same-permissions -xf - || exit 43',
    '"$maven" -B -o -Dmaven.repo.local=/tmp/m2 -Dstyle.color=never -DskipTests=false -Dmaven.test.skip=false '+
      (steer?'-f platform/pom.xml -pl :steer -am ':'')+'test > /tmp/build.log 2>&1 || { tail -c 49152 /tmp/build.log; exit 44; }',
    // 只统计本轮新产生的报告，不能以 Maven 退出码或日志中的“成功”代替实际运行测试。
    ...(steer?['test -d ./target/surefire-reports || exit 45']:[]),
    'find '+(steer?'./target/surefire-reports':'.')+' -type f -path "*/target/surefire-reports/TEST-*.xml" '+
      '-exec grep -h -m1 "^<testsuite " {} +',
  ].join('\n');
}

function report(output){
  let tests=0, skipped=0, errors=0;
  for(const line of output.split('\n')){
    if(!line.startsWith('<testsuite ')) continue;
    const count=key=>Number(line.match(new RegExp(' '+key+'="([0-9]{1,7})"'))?.[1]);
    tests+=count('tests');skipped+=count('skipped');errors+=count('errors')+count('failures');
  }
  if(errors!==0||!(tests>skipped)) return failure('NO_TESTS','没有有效的通过记录，请核对 Surefire 是否实际运行了测试');
  return {ok:true,code:'PASSED',tests,skipped,summary:'Java 21 离线测试通过 '+(tests-skipped)+' 项，跳过 '+skipped+' 项，使用临时 PostgreSQL'};
}

// 异常名只用于映射，断言值、参数、路径、包名和异常原文一律不回传。
const categories=new Map([
  ['AssertionFailedError','断言'],['AssertionError','断言'],['ComparisonFailure','断言'],
  ['NoSuchElementException','未找到元素'],['NoSuchElement','未找到元素'],
  ['TimeoutException','超时'],['Timeout','超时'],['SocketTimeoutException','超时'],
  ['SQLException','数据库'],['PSQLException','数据库'],['PSQL','数据库'],
  ['DataAccessException','数据库'],['DuplicateKeyException','唯一约束'],['DuplicateKey','唯一约束'],
  ['NullPointerException','空指针'],['NullPointer','空指针'],
  ['IllegalStateException','状态异常'],['IllegalState','状态异常'],
]);
function failedCases(log,methods){
  const found=new Map(),locations=ranges.get(methods);
  let active;
  for(const line of log.split(/\r?\n/)){
    if(line.startsWith('[')){
      active=undefined;
      // Surefire 的单例失败行与尾部汇总行。参数化用例只识别源码中的方法名。
      const match=line.match(/^\[ERROR\] +((?:[A-Za-z_]\w*\.)*)([A-Za-z]\w{0,63})((?:\$\w+)*)\.([a-zA-Z_]\w{0,159})(?=:\d|\(|\[| +(?:»|-- Time elapsed:))/);
      if(!match)continue;
      const [,prefix,type,nested,name]=match,id=type+'.'+name;
      if(!methods.has(id))continue;
      const range=nested?undefined:locations?.get(id);
      if(range&&prefix&&prefix+type!==range.qualified)continue;
      const row=found.get(id)??{id,type,name};
      found.set(id,row);
      const suffix=line.slice(match[0].length);
      const number=Number(suffix.match(/^:([1-9]\d{0,6})(?=\s|$)/)?.[1]);
      if(range&&number>=range.start&&number<=range.end)row.line??=number;
      row.category??=categories.get(suffix.match(/^(?::\d+)? +» +(\w+)\b/)?.[1]);
      if(suffix.includes(' -- Time elapsed:'))active={range,row};
      continue;
    }
    if(!active)continue;
    const {range,row}=active;
    const exception=line.match(/^\s*(?:Caused by: )?(?:[A-Za-z_]\w*\.)+(\w+)(?=:|$)/);
    if(exception)row.category??=categories.get(exception[1]);
    const frame=line.match(/^\s*at ([\w.]+)\.(\w+)\((\w+)\.java:([1-9]\d{0,6})\)$/);
    if(frame&&range&&frame[1]===range.qualified&&frame[2]===row.name&&frame[3]===row.type&&
       +frame[4]>=range.start&&+frame[4]<=range.end)row.line??=+frame[4];
  }
  // 优先覆盖不同的测试类，在回执预算内保留长方法名的首尾及诊断。
  const classes=new Set(),first=[],rest=[];
  for(const row of found.values()){
    (classes.has(row.type)?rest:first).push(row);
    classes.add(row.type);
  }
  const rows=[...first,...rest].slice(0,4);
  if(!rows.length)return '';
  const budget=Math.floor(220/rows.length)-1;
  return '。请检查 '+rows.map(({id,type,name,line,category})=>{
    const detail=(line?':'+line:'')+(category?'（'+category+'）':'');
    const left=budget-detail.length;
    if(id.length<=left)return id+detail;
    const label=type.length>left/2?type.slice(0,Math.floor(left/2)-1)+'…':type;
    const space=left-label.length-1;
    return label+'.'+(name.length<=space?name:name.slice(0,space-7)+'…'+name.slice(-6))+detail;
  }).join('、');
}

export function buildFailure(error,methods=new Set()){
  const log=String(error.stdout||'');
  if(error.code===44){
    const failed=[...log.matchAll(/^(?:\[(?:ERROR|INFO|WARN)\] +)?Tests run: (\d{1,7}), Failures: (\d{1,7}), Errors: (\d{1,7})/gm)].at(-1);
    if(failed&&(+failed[2]||+failed[3]))return failure('TEST','Java 单元测试未通过，运行 '+failed[1]+' 项，失败 '+
      failed[2]+' 项，错误 '+failed[3]+' 项'+failedCases(log,methods));
  }
  if(error.code===40||/offline mode|has not been downloaded|Could not resolve|Unresolvable|Non-resolvable/i.test(log)) return missing;
  if(error.code===41) return failure('JDK','JDK 21 编译器或 Maven 3.9 不可用');
  if(error.code===42) return failure('DATABASE','临时 PostgreSQL 未通过 JDBC 连接检查');
  if(error.code===43) return invalid;
  if(error.code===45) return failure('NO_TESTS','未生成 Steer 测试报告，请检查 Surefire 设置');
  if(error.code===44){
    const where=log.match(/\.java:\[(\d{1,7}),(\d{1,6})\]/);
    if(where) return failure('COMPILE','Java 编译失败，请核对编译错误所在的第 '+where[1]+' 行、第 '+where[2]+' 列');
    return failure('MAVEN','Maven 离线构建失败，请核对项目配置与测试代码');
  }
  if(error.code===137) return failure('LIMIT','Java 验收超出时间或内存限制');
  return dockerFailure;
}

async function clear(docker,label){
  for(let n=0;n<3;n++){
    const {stdout}=await docker(['ps','-aq','--no-trunc','--filter','label='+label],{cleanup:true,timeout:6000});
    const ids=stdout.trim().split('\n').filter(Boolean);
    if(!ids.length) return;
    if(ids.some(id=>!/^[a-f0-9]{64}$/.test(id))) break;
    await docker(['rm','-f','-v',...ids],{cleanup:true,timeout:8000}).catch(()=>{});
    await delay(150);
  }
  throw Error('容器未清理');
}

// 失败只保留输入摘要。后续返工须先核对草稿与实际受测文件一致。
export function sourceDigest(files){
  const sorted=[...files].sort(([a],[b])=>a===b?0:a<b?-1:1);
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

async function check(dir,signal,probe,migrationRepo){
  // 原生 Windows 暂无本检查要求的可信 Linux 容器入口。不可回落到宿主 Maven 或业务数据库。
  if(process.platform==='win32')return signal?.aborted?cancelled:failure('ISOLATION_UNAVAILABLE',
    '当前 Windows 节点未接入隔离 Java 验收环境，尚未执行。请将该项交给具备离线 Maven 和临时 PostgreSQL 的隔离节点。');
  if(running) return busy;
  if(signal!=null&&!(signal instanceof AbortSignal)) return invalid;
  const lifetime=probe?35:javaCheckSeconds;
  const deadline=performance.now()+lifetime*1000;
  const timeout=AbortSignal.timeout(lifetime*1000);
  const stop=signal?AbortSignal.any([signal,timeout]):timeout;
  const stopped=()=>signal?.aborted?cancelled:failure('TIMEOUT','Java 验收超时');
  const label='org.steer.java='+randomUUID();
  let scratch,docker,project,outcome,stage=invalid,started=false;
  running=true;
  try{
    stop.throwIfAborted();
    scratch=await mkdtemp(join(tmpdir(),'steer-rd-java-'));
    project=probe?null:await source(dir,scratch,stop);
    if(project&&migrationRepo){
      stage=failure('BASELINE','无法核对迁移版本，基准可能已更新。请核对任务分支后再测。');
      const conflict=await migrationConflict(migrationRepo,project.files,stop);
      if(conflict)throw conflict;
    }
    stage=missing;
    if(await realpath(cache)!==cache||!(await lstat(cache)).isDirectory()||/[,\n"]/.test(cache)) throw missing;
    // 只挂载管理员已校验的离线发行版，永不运行仓库提供的 mvnw。
    const distribution=[];
    if(existsSync(maven)&&await realpath(maven)===maven&&(await lstat(maven)).isDirectory()){
      distribution.push('--mount','type=bind,source='+maven+',target=/opt/rd-maven,readonly,bind-recursive=disabled',
        '-e','MAVEN_HOME=/opt/rd-maven');
    }
    stage=dockerFailure;
    docker=await localDocker(scratch,stop);
    const versions=await docker(['image','inspect','--format','{{.Id}}',...images]);
    const ids=versions.stdout.trim().split('\n');
    if(ids.length!==2||!ids.every(id=>/^sha256:[0-9a-f]{64}$/.test(id))) throw dockerFailure;
    // 固定 PG 容器名同时充当同一 Docker 引擎上的独占锁。回收时只按本次随机标签筛选。
    const commonRun=['run',...common,'--label',label];
    // 协调器意外退出时，两个容器也只保留剩余时间和短暂的退出余量。
    const ttl=()=>['-k','3',String(Math.max(0,Math.ceil((deadline-performance.now())/1000))+10),'/bin/sh','-ec'];
    started=true;
    const pg=await docker([...commonRun,'--detach','--name','steer-rd-java-isolated-db','--network','none',
      '--user','999:999','--cpus=1','--memory=768m','--memory-swap=768m','--pids-limit=160',
      '--tmpfs','/var/lib/postgresql:rw,nosuid,nodev,noexec,uid=999,gid=999,mode=0700,size=384m',
      '--tmpfs','/tmp:rw,nosuid,nodev,noexec,uid=999,gid=999,mode=0700,size=32m',ids[0],...ttl(),database])
      .catch(error=>{
        // 只有争用数据库容器名才算排队，项目自身的构建错误一律不得重置次数。
        if(/container name .*steer-rd-java-isolated-db.*already in use/i.test(error.stderr||''))throw busy;
        throw error;
      });
    const pgId=pg.stdout.trim();
    if(!/^[0-9a-f]{64}$/.test(pgId)) throw dockerFailure;
    const result=await docker([...commonRun,'--interactive','--network','container:'+pgId,
      '--user','10001:10001','--cpus=2','--memory=3072m','--memory-swap=3072m','--pids-limit=384',
      '--tmpfs','/tmp:rw,nosuid,nodev,uid=10001,gid=10001,mode=0700,size=1024m',
      '--mount','type=bind,source='+cache+',target=/cache,readonly,bind-recursive=disabled',
      ...distribution,'-e','MAVEN_SKIP_RC=1','-e','HOME=/tmp/home','-e','MAVEN_CONFIG=/tmp/home/.m2','-e','MAVEN_OPTS=-Xmx640m',
      '-e','JAVA_TOOL_OPTIONS=-Duser.home=/tmp/home -XX:ActiveProcessorCount=2',
      '-e','STEER_TEST_POSTGRES_URL=jdbc:postgresql://127.0.0.1:5432/postgres',
      ids[1],...ttl(),verify+(probe?'':'\n'+build(project.steer))],
      {timeout:lifetime*1000,input:project?.archive});
    outcome=probe?{ok:true,code:'READY',summary:'Java 21 编译、Maven 3.9 及临时 PostgreSQL 连接检查通过'}:report(result.stdout);
    if(!probe&&outcome.ok) outcome.files=project.files;
  }catch(error){
    if(stop.aborted) outcome=stopped();
    else if(error?.ok===false) outcome=error;
    else outcome=docker?buildFailure(error,project?.methods):stage;
  }finally{
    try{if(started) await clear(docker,label);}
    catch{outcome=failure('CLEANUP','无法确认 Java 临时容器已清理，请检查 Docker');}
    try{if(scratch) await rm(scratch,{recursive:true,force:true,maxRetries:2});}
    catch{outcome=failure('CLEANUP','Java 验收工作副本清理失败');}
    running=false;
  }
  if(outcome.ok&&stop.aborted) return stopped();
  if(project&&['NO_TESTS','COMPILE','TEST','MAVEN','MIGRATION'].includes(outcome.code)){
    outcome.sourceDigest=sourceDigest(project.files);
  }
  return outcome;
}

export async function probeJava({signal}={}){return check(null,signal,true);}
export async function checkJava(dir,{signal,migrationRepo}={}){
  return check(dir,signal,false,migrationRepo);
}
