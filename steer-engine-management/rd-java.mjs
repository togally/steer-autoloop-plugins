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
const trustedCli=['/usr/local/bin/docker','/opt/homebrew/bin/docker','/usr/bin/docker'].find(path=>existsSync(path));
const common=['--pull=never','--rm','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges',
  '--log-driver=none','--ulimit','nofile=1024:1024','--entrypoint','/usr/bin/timeout'];
const MiB=1024*1024;
const failure=(code,summary)=>({ok:false,code,summary});
const busy=failure('BUSY','有另一项 Java 验收正在运行，请稍后重试');
const invalid=failure('SOURCE','请使用独立仓库目录并检查链接、特殊文件和源码大小');
const missing=failure('CACHE','离线 Maven 依赖不全，请补齐节点的公共依赖缓存');
const dockerFailure=failure('DOCKER','请检查本机 Docker 连接及已缓存的 Maven 3.9 / JDK 21 和 PostgreSQL 18 镜像');
let running=false;

// 只打包普通文件。不挂载仓库、用户目录或 Docker 套接字，也不在宿主机执行仓库脚本。
async function source(dir,scratch,signal){
  if(typeof dir!=='string'||!isAbsolute(dir)||resolve(dir)==='/'||await realpath(dir)!==resolve(dir)) throw invalid;
  const repo=resolve(dir);
  if([HOME,tools,scratch].some(path=>path===repo||path.startsWith(repo+'/'))) throw invalid;
  const root=join(scratch,'source');
  const files=new Map();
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
        await writeFile(join(root,name),data,{mode:0o600,flag:'wx'});
        files.set(name,createHash('sha256').update(data).digest('hex'));
      }finally{await file.close();}
    }
  }
  await visit(repo,'',0);
  if(!hasPom) throw failure('NO_POM','仓库根目录缺少 pom.xml，无法运行 Maven 验收');
  const {stdout}=await run('/usr/bin/tar',['-cf','-','-C',root,'.'],
    {env,cwd:'/',signal,timeout:20000,maxBuffer:128*MiB,encoding:'buffer'});
  return {archive:stdout,files,steer:platform&&steer};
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

function buildFailure(error){
  const log=String(error.stdout||'');
  if(error.code===40||/offline mode|has not been downloaded|Could not resolve|Unresolvable|Non-resolvable/i.test(log)) return missing;
  if(error.code===41) return failure('JDK','JDK 21 编译器或 Maven 3.9 不可用');
  if(error.code===42) return failure('DATABASE','临时 PostgreSQL 未通过 JDBC 连接检查');
  if(error.code===43) return invalid;
  if(error.code===45) return failure('NO_TESTS','未生成 Steer 测试报告，请检查 Surefire 设置');
  if(error.code===44){
    const where=log.match(/\.java:\[(\d{1,7}),(\d{1,6})\]/);
    if(where) return failure('COMPILE','Java 编译失败，请核对编译错误所在的第 '+where[1]+' 行、第 '+where[2]+' 列');
    const failed=[...log.matchAll(/Tests run: (\d{1,7}), Failures: (\d{1,7}), Errors: (\d{1,7})/g)].at(-1);
    if(failed) return failure('TEST','Java 单元测试未通过，运行 '+failed[1]+' 项，失败 '+failed[2]+' 项，错误 '+failed[3]+' 项');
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
  if(running) return busy;
  if(signal!=null&&!(signal instanceof AbortSignal)) return invalid;
  const lifetime=probe?35:480;
  const timeout=AbortSignal.timeout(lifetime*1000);
  const stop=signal?AbortSignal.any([signal,timeout]):timeout;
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
    const ttl=['-k','3',String(lifetime+10),'/bin/sh','-ec'];
    started=true;
    const pg=await docker([...commonRun,'--detach','--name','steer-rd-java-isolated-db','--network','none',
      '--user','999:999','--cpus=1','--memory=768m','--memory-swap=768m','--pids-limit=160',
      '--tmpfs','/var/lib/postgresql:rw,nosuid,nodev,noexec,uid=999,gid=999,mode=0700,size=384m',
      '--tmpfs','/tmp:rw,nosuid,nodev,noexec,uid=999,gid=999,mode=0700,size=32m',ids[0],...ttl,database]);
    const pgId=pg.stdout.trim();
    if(!/^[0-9a-f]{64}$/.test(pgId)) throw dockerFailure;
    const result=await docker([...commonRun,'--interactive','--network','container:'+pgId,
      '--user','10001:10001','--cpus=2','--memory=3072m','--memory-swap=3072m','--pids-limit=384',
      '--tmpfs','/tmp:rw,nosuid,nodev,uid=10001,gid=10001,mode=0700,size=1024m',
      '--mount','type=bind,source='+cache+',target=/cache,readonly,bind-recursive=disabled',
      ...distribution,'-e','MAVEN_SKIP_RC=1','-e','HOME=/tmp/home','-e','MAVEN_CONFIG=/tmp/home/.m2','-e','MAVEN_OPTS=-Xmx640m',
      '-e','JAVA_TOOL_OPTIONS=-Duser.home=/tmp/home -XX:ActiveProcessorCount=2',
      '-e','STEER_TEST_POSTGRES_URL=jdbc:postgresql://127.0.0.1:5432/postgres',
      ids[1],...ttl,verify+(probe?'':'\n'+build(project.steer))],
      {timeout:lifetime*1000,input:project?.archive});
    outcome=probe?{ok:true,code:'READY',summary:'Java 21 编译、Maven 3.9 及临时 PostgreSQL 连接检查通过'}:report(result.stdout);
    if(!probe&&outcome.ok) outcome.files=project.files;
  }catch(error){
    if(stop.aborted) outcome=signal?.aborted?failure('CANCELLED','Java 验收已取消'):failure('TIMEOUT','Java 验收超时');
    else if(error?.ok===false) outcome=error;
    else if(/container name .*already in use/i.test(error.stderr||'')) outcome=busy;
    else outcome=docker?buildFailure(error):stage;
  }finally{
    try{if(started) await clear(docker,label);}
    catch{outcome=failure('CLEANUP','无法确认 Java 临时容器已清理，请检查 Docker');}
    try{if(scratch) await rm(scratch,{recursive:true,force:true,maxRetries:2});}
    catch{outcome=failure('CLEANUP','Java 验收工作副本清理失败');}
    running=false;
  }
  if(outcome.ok&&stop.aborted) return failure('CANCELLED','Java 验收已取消');
  if(project&&['NO_TESTS','COMPILE','TEST','MAVEN','MIGRATION'].includes(outcome.code)){
    outcome.sourceDigest=sourceDigest(project.files);
  }
  return outcome;
}

export async function probeJava({signal}={}){return check(null,signal,true);}
export async function checkJava(dir,{signal,migrationRepo}={}){
  const started=Date.now();
  for(;;){
    const result=await check(dir,signal,false,migrationRepo);
    if(!migrationRepo||result.code!=='BUSY'||Date.now()-started>=15000||signal?.aborted)return result;
    // 同一节点只允许一个隔离数据库。短暂占用时在本轮等候，不能误停或复用其他任务的容器。
    try{await delay(1500,null,{signal});}catch{return failure('CANCELLED','Java 验收已取消');}
  }
}
