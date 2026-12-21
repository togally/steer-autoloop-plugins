import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {link,mkdir,mkdtemp,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {buildFailure,checkJava,indexTestMethods,probeJava,withJavaSlot} from '../steer-engine-management/rd-java.mjs';

async function fixture(t){
  const dir=await mkdtemp(join(await realpath(tmpdir()),'rd-java-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return dir;
}

test('离线验收拒绝符号链接、硬链接、相对路径和缺少 Maven 描述的目录',async t=>{
  const dir=await fixture(t);
  assert.equal((await checkJava('.')).code,'SOURCE');
  assert.equal((await checkJava(dir)).code,'NO_POM');
  await writeFile(join(dir,'source'),'不应出现在回执中');
  await symlink(join(dir,'source'),join(dir,'pom.xml'));
  assert.equal((await checkJava(dir)).code,'SOURCE');
  await rm(join(dir,'pom.xml'));
  await link(join(dir,'source'),join(dir,'pom.xml'));
  assert.equal((await checkJava(dir)).code,'SOURCE');
});

test('预检仍限 35 秒，正式验收共享 15 分钟超时，超时后释放独占锁',async t=>{
  const dir=await fixture(t);
  const limits=[];
  const timer=t.mock.method(AbortSignal,'timeout',ms=>{
    limits.push(ms);
    return AbortSignal.abort();
  });
  assert.equal((await probeJava()).code,'TIMEOUT');
  assert.equal((await checkJava(dir)).code,'TIMEOUT');
  assert.deepEqual(limits,[35_000,900_000]);
  timer.mock.restore();
  assert.equal((await checkJava(dir)).code,'NO_POM');
});

test('同一节点不并发执行，取消后释放独占锁',async t=>{
  const dir=await fixture(t);
  const ctrl=new AbortController();
  const active=checkJava(dir,{signal:ctrl.signal});
  assert.equal((await probeJava()).code,'BUSY');
  ctrl.abort();
  assert.equal((await active).code,'CANCELLED');
  assert.equal((await probeJava({signal:ctrl.signal})).code,'CANCELLED');
  assert.equal((await checkJava(dir)).code,'NO_POM');
});

test('同进程按申请次序放行，已取消、已超时和超出队列上限的请求不会启动',async()=>{
  const calls=[],worker=new AbortController(),cancel=new AbortController();
  const {promise,resolve}=Promise.withResolvers();
  const first=withJavaSlot(async()=>{calls.push(0);await promise;return {ok:true};},worker.signal,10);
  const wait=(i,signal=worker.signal,ms=2000)=>withJavaSlot(async()=>{
    calls.push(i);return {ok:true};
  },signal,ms);
  const second=wait(1),third=wait(2,cancel.signal),fourth=wait(3),expired=wait(4,worker.signal,10);
  const extra=Array.from({length:12},(_,i)=>wait(5+i));
  assert.equal((await wait(17)).code,'BUSY');
  cancel.abort();
  assert.equal((await third).code,'CANCELLED');
  await new Promise(done=>setTimeout(done,40));
  assert.equal((await expired).code,'BUSY');
  assert.deepEqual(calls,[0]);
  resolve();
  assert.ok((await Promise.all([first,second,fourth,...extra])).every(r=>r.ok));
  assert.deepEqual(calls,[0,1,3,...Array.from({length:12},(_,i)=>5+i)]);
});

test('跨进程竞争可中止，驱动异常后下一项仍能取得独占环境',async()=>{
  const ctrl=new AbortController();
  let calls=0;
  const active=withJavaSlot(async()=>{
    calls++;
    setTimeout(()=>ctrl.abort(),10);
    return {code:'BUSY'};
  },ctrl.signal,1000);
  assert.equal((await active).code,'CANCELLED');
  assert.equal(calls,1);
  const {signal}=new AbortController();
  await assert.rejects(withJavaSlot(async()=>{throw new Error('工具中断');},signal,1000),/工具中断/);
  assert.ok((await withJavaSlot(async()=>({ok:true}),signal,1000)).ok);
});

test('只返回源码可定位的失败方法，不透传参数、异常、可疑标识、日志伪造的方法或路径',()=>{
  const methods=new Set();
  const bytes=Buffer.from('void verifiesIsolation() {} void otherCase() {} void ghp_fixtureSecret() {}');
  indexTestMethods(methods,'src/test/java/demo/IsolationTest.java',bytes);
  indexTestMethods(methods,'src/main/java/demo/AnotherTest.java',bytes);
  const stdout=[
    '[ERROR] demo.IsolationTest.verifiesIsolation -- Time elapsed: 0.02 s <<< FAILURE!',
    '[ERROR]   IsolationTest.verifiesIsolation:15 Could not resolve private fixture',
    '[ERROR]   IsolationTest.otherCase(secret-private)[1] » /home/name/token',
    '[ERROR]   AnotherTest.otherCase:99 password',
    '[ERROR]   IsolationTest.notInSource:19 bad',
    '[ERROR]   IsolationTest.ghp_fixtureSecret:20 token',
    '[ERROR] Tests run: 114, Failures: 4, Errors: 2, Skipped: 5',
  ].join('\n');
  const result=buildFailure({code:44,stdout},methods);
  assert.equal(result.code,'TEST');
  assert.equal(result.summary,'Java 单元测试未通过，运行 114 项，失败 4 项，错误 2 项。请检查 IsolationTest.verifiesIsolation、IsolationTest.otherCase');
  assert.doesNotMatch(buildFailure({code:44,stdout}).summary,/Isolation|token|fixture/);
  assert.equal(buildFailure({code:44,stdout:'[ERROR] Tests run: 1, Failures: 0, Errors: 0'}).code,'MAVEN');
});

function describeFailure(methods,...lines){
  const stdout=[...lines,'[ERROR] Tests run: 123, Failures: 1, Errors: 2, Skipped: 5'].join('\n');
  return buildFailure({code:44,stdout},methods).summary;
}

test('只映射白名单异常，行号必须在同名源码的方法体内；拒绝伪造路径、参数和跨方法调用',()=>{
  const methods=new Set();
  const bytes=Buffer.from([
    'package alpha;','class ReceiptTest {',
    '  // void bogus() {}','  void firstCase(String param) {',
    '    String value = "} void fake() {";', '    if (true) { call(); }','  }',
    '  void secondCase() { call(); }','}',
  ].join('\r\n'));
  indexTestMethods(methods,'module/src/test/java/alpha/ReceiptTest.java',bytes);
  const start='[ERROR] alpha.ReceiptTest.firstCase(java.lang.String)[1] -- Time elapsed: 1.2 s <<< ERROR!';
  const result=describeFailure(methods,start,
    'java.util.NoSuchElementException: private fixture',
    ' at beta.ReceiptTest.firstCase(ReceiptTest.java:5)',
    ' at alpha.ReceiptTest.firstCase(Wrong.java:5)',
    ' at alpha.ReceiptTest.firstCase(ReceiptTest.java:8)',
    ' at alpha.ReceiptTest.firstCase(ReceiptTest.java:6)',
    '[ERROR]   ReceiptTest.firstCase:1000 leaked',
    '[ERROR]   ReceiptTest.secondCase:8 » PSQL /home/private/params',
    '[ERROR]   ReceiptTest.bogus:3 unauthorized','[ERROR]   ReceiptTest.fake:5 not a method');
  assert.equal(result.split('请检查 ')[1],'ReceiptTest.firstCase:6（未找到元素）、ReceiptTest.secondCase:8（数据库）');
  assert.equal(describeFailure(methods,start,'private.CustomError: private','[ERROR]   ReceiptTest.firstCase:8 SQL')
    .split('请检查 ')[1],'ReceiptTest.firstCase');
  indexTestMethods(methods,'other/src/test/java/alpha/ReceiptTest.java',bytes);
  assert.equal(describeFailure(methods,start,'org.opentest4j.AssertionFailedError: sensitive',
    ' at alpha.ReceiptTest.firstCase(ReceiptTest.java:6)','[ERROR]   ReceiptTest.firstCase:6')
    .split('请检查 ')[1],'ReceiptTest.firstCase（断言）');
});

test('长用例不挤掉别的测试类，分类和摘要预算不受原始文本影响',()=>{
  const methods=new Set(),lines=[];
  for(const type of ['AlphaFixtureTest','BetaFixtureTest','GammaFixtureTest']){
    const count=type.startsWith('Alpha')?5:1;
    const names=Array.from({length:count},(_,i)=>'checks'+'Scenario'.repeat(12)+'CaseNumber'+i);
    indexTestMethods(methods,'src/test/java/'+type+'.java',
      Buffer.from('class '+type+' {\n'+names.map(name=>'void '+name+'() {}').join('\n')+'\n}'));
    names.forEach((name,index)=>lines.push('[ERROR]   '+type+'.'+name+':'+(index+2)+' » Timeout private'));
  }
  const report=describeFailure(methods,...lines);
  assert.match(report,/AlphaFixtureTest.*BetaFixtureTest.*GammaFixtureTest/);
  assert.match(report,/…umber0:2（超时）/);
  assert.doesNotMatch(report,/private|Timeout/);
  assert.ok(report.length<300);
});

const integration={skip:process.env.STEER_RD_JAVA_INTEGRATION!=='1',timeout:150000};
const pom=[
  '<project>',
  '  <modelVersion>4.0.0</modelVersion>',
  '  <groupId>fixture</groupId><artifactId>demo</artifactId><version>1.0.0</version>',
  '  <properties><maven.compiler.release>21</maven.compiler.release></properties>',
  '  <dependencies>',
  '    <dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>6.0.3</version><scope>test</scope></dependency>',
  '    <dependency><groupId>org.postgresql</groupId><artifactId>postgresql</artifactId><version>42.7.14</version><scope>test</scope></dependency>',
  '  </dependencies>',
  '  <build><plugins>',
  ...[['resources','3.3.1'],['compiler','3.16.0'],['surefire','3.6.0']].map(([name,version])=>
    '    <plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-'+name+'-plugin</artifactId><version>'+version+'</version></plugin>'),
  '  </plugins></build>',
  '</project>',
].join('\n');
const source=[
  'import java.net.NetworkInterface;',
  'import java.nio.file.Files;',
  'import java.nio.file.Path;',
  'import java.sql.DriverManager;',
  'import org.junit.jupiter.api.Assertions;',
  'import org.junit.jupiter.api.Test;',
  '/** 验证单独的回环数据库、只读依赖与一次性工作目录。 */',
  'class IsolationTest {',
  '    @Test',
  '    void verifiesIsolation() throws Exception {',
  '        var interfaces = NetworkInterface.getNetworkInterfaces();',
  '        while (interfaces.hasMoreElements()) {',
  '            Assertions.assertTrue(interfaces.nextElement().isLoopback());',
  '        }',
  '        Assertions.assertFalse(Files.isWritable(Path.of("/cache")));',
  '        Assertions.assertFalse(Files.exists(Path.of("/var/run/docker.sock")));',
  '        Assertions.assertFalse(Files.exists(Path.of(".git")));',
  '        Assertions.assertNull(System.getenv("STEER_RD_JAVA_INTEGRATION"));',
  '        Assertions.assertTrue(Files.readString(Path.of("/proc/self/status")).contains("NoNewPrivs:\\t1"));',
  '        Assertions.assertNotEquals("root", System.getProperty("user.name"));',
  '        var url = System.getenv("STEER_TEST_POSTGRES_URL");',
  '        try (var connection = DriverManager.getConnection(url, "steertest", "");',
  '             var statement = connection.createStatement()) {',
  '            statement.execute("CREATE TABLE isolated (id bigint PRIMARY KEY)");',
  '        }',
  '        Files.writeString(Path.of("only-in-container"), "ok");',
  '    }',
  '}',
].join('\n');

test('真实 JDK + PostgreSQL 验收不污染宿主，构建失败不透传原始日志',integration,async t=>{
  const dir=await fixture(t);
  const src=join(dir,'src','test','java');
  await mkdir(src,{recursive:true});
  await mkdir(join(dir,'.git'));
  await mkdir(join(dir,'.mvn'));
  await writeFile(join(dir,'.mvn','maven.config'),'-DskipTests=true');
  await writeFile(join(dir,'pom.xml'),pom);
  const file=join(src,'IsolationTest.java');
  await writeFile(file,source);
  assert.equal((await probeJava()).code,'READY');
  const result=await checkJava(dir);
  assert.equal(result.code,'PASSED',result.summary);
  assert.equal(result.tests,1);
  assert.equal(result.files.size,2);
  assert.equal(result.files.get('src/test/java/IsolationTest.java'),createHash('sha256').update(source).digest('hex'));
  assert.equal(result.files.get('pom.xml'),createHash('sha256').update(pom).digest('hex'));
  assert.doesNotMatch(result.summary,/IsolationTest/);
  assert.equal(result.skipped,0);
  await assert.rejects(realpath(join(dir,'target')),{code:'ENOENT'});
  await assert.rejects(realpath(join(dir,'only-in-container')),{code:'ENOENT'});
  await writeFile(file,source.replace('Files.writeString','Assertions.fail("private fixture");\n        Files.writeString'));
  const failure=await checkJava(dir);
  assert.equal(failure.code,'TEST',failure.summary);
  assert.match(failure.summary,/IsolationTest\.verifiesIsolation/);
  assert.doesNotMatch(JSON.stringify(failure),/private fixture/);
  assert.equal(failure.files,undefined);
  await writeFile(file,source.replace('@Test','@Test @org.junit.jupiter.api.Disabled'));
  assert.equal((await checkJava(dir)).code,'NO_TESTS');
});

test('中途停止构建，释放本次临时容器后才可再次验收',integration,async t=>{
  const dir=await fixture(t);
  const src=join(dir,'src','test','java');
  await mkdir(src,{recursive:true});
  await writeFile(join(dir,'pom.xml'),pom);
  await writeFile(join(src,'IsolationTest.java'),source.replace('Files.writeString','Thread.sleep(60000L); Files.writeString'));
  const result=await checkJava(dir,{signal:AbortSignal.timeout(3500)});
  assert.equal(result.code,'CANCELLED');
  assert.equal(result.files,undefined);
  assert.equal((await probeJava()).code,'READY');
});
