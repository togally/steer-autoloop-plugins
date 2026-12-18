import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {link,mkdir,mkdtemp,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {checkJava,probeJava} from '../steer-engine-management/rd-java.mjs';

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
