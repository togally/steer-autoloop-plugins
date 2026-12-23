import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,linkSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {checkJava} from '../steer-engine-management/lab/check-java.mjs';

const onlyMac={skip:process.platform!=='darwin',timeout:30000};
function sample(t,body='assert demo.Sample.value().equals("示例");'){
  const cwd=realpathSync.native(mkdtempSync(join(tmpdir(),'lab-java-input-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const main=join(cwd,'src/main/java/demo'),tests=join(cwd,'src/test/java');
  mkdirSync(main,{recursive:true});
  mkdirSync(tests,{recursive:true});
  const source=join(main,'Sample.java'),entry=join(tests,'SmokeTest.java');
  writeFileSync(source,`package demo;
public class Sample {
    public static String value() { return java.util.List.of("示例").getFirst(); }
}`);
  if(body!==null)writeFileSync(entry,`public class SmokeTest {
    public static void main(String[] args) throws Exception {
        ${body}
    }
}`);
  return {cwd,source,entry};
}

test('预先取消或平台没有系统沙箱时跳过',async()=>{
  assert.equal((await checkJava({cwd:'.',signal:AbortSignal.abort()})).status,'skip');
  if(process.platform!=='darwin')assert.equal((await checkJava({cwd:'.'})).status,'skip');
});

test('真实 JDK 21 编译、临时读写与回环 HTTP，无构建工具和继承变量',onlyMac,async t=>{
  const {cwd}=sample(t,`
        assert SmokeTest.class.desiredAssertionStatus();
        assert demo.Sample.value().equals("示例");
        assert System.getenv("LAB_JAVA_TEST_SECRET") == null;
        var file = java.nio.file.Files.createTempFile("local", ".txt");
        java.nio.file.Files.writeString(file, "内容");
        assert java.nio.file.Files.readString(file).equals("内容");
        int port = Integer.parseInt(System.getenv("STEER_TEST_PORT"));
        var address = new java.net.InetSocketAddress("127.0.0.1", port);
        var server = com.sun.net.httpserver.HttpServer.create(address, 0);
        server.createContext("/", exchange -> {
            try (exchange) { exchange.sendResponseHeaders(204, -1); }
        });
        server.start();
        try (var client = java.net.http.HttpClient.newHttpClient()) {
            var uri = java.net.URI.create("http://127.0.0.1:" + port + "/");
            var req = java.net.http.HttpRequest.newBuilder(uri).GET().build();
            var response = client.send(req, java.net.http.HttpResponse.BodyHandlers.discarding());
            assert response.statusCode() == 204;
        } finally {
            server.stop(0);
        }`);
  writeFileSync(join(cwd,'pom.xml'),'无效的 POM 应忽略');
  writeFileSync(join(cwd,'mvnw'),'#!/bin/sh\ntouch script-ran\n',{mode:0o700});
  const old=process.env.LAB_JAVA_TEST_SECRET;
  process.env.LAB_JAVA_TEST_SECRET='UNTRUSTED';
  t.after(()=>{
    if(old===undefined)delete process.env.LAB_JAVA_TEST_SECRET;
    else process.env.LAB_JAVA_TEST_SECRET=old;
  });
  const result=await checkJava({cwd});
  assert.equal(result.status,'pass',result.summary);
  assert.equal(existsSync(join(cwd,'script-ran')),false);
  assert.equal(existsSync(join(cwd,'src/test/java/SmokeTest.class')),false);
});

test('编译失败保留文件、行列、诊断，排除源码和敏感值',onlyMac,async t=>{
  const {cwd,source}=sample(t);
  writeFileSync(source,'package demo;\npublic class Sample {\n    int value = UNTRUSTED_SECRET;\n}');
  const result=await checkJava({cwd});
  assert.equal(result.status,'fix',result.summary);
  assert.match(result.summary,/Sample\.java:3:\d+ .*resolve/);
  assert.doesNotMatch(result.summary,/UNTRUSTED|SECRET|[/\\]/);
  assert.ok(result.summary.length<=1600);
});

test('服务吞掉异常后只提示已知源文件和异常类型，日志随临时目录清理',onlyMac,async t=>{
  const {cwd,source}=sample(t,'assert demo.Sample.value() == 200 : "expected 200, got 503: UNTRUSTED";');
  writeFileSync(source,`package demo;
public class Sample {
    public static int value() {
        try { throw new NullPointerException("token=UNTRUSTED"); }
        catch (RuntimeException problem) { return 503; }
    }
}`);
  const result=await checkJava({cwd});
  assert.equal(result.status,'fix');
  assert.match(result.summary,/Sample\.java:4 .*NullPointerException/);
  assert.doesNotMatch(result.summary,/UNTRUSTED|token|[/\\]/);
});

test('状态断言保留两项状态码，丢弃完整响应、路径和凭据',onlyMac,async t=>{
  const {cwd}=sample(t,'assert false : "expected 201, got 500: token=UNTRUSTED /private/path";');
  const result=await checkJava({cwd});
  assert.equal(result.status,'fix');
  assert.match(result.summary,/预期 201，实际 500/);
  assert.doesNotMatch(result.summary,/UNTRUSTED|token|[/\\]/);
});

test('运行断言失败只保留错误类型和位置',onlyMac,async t=>{
  const {cwd}=sample(t,'System.out.println("/private/UNTRUSTED"); assert false : "token=UNTRUSTED";');
  const result=await checkJava({cwd});
  assert.equal(result.status,'fix',result.summary);
  assert.match(result.summary,/SmokeTest\.java:3 .*AssertionError/);
  assert.doesNotMatch(result.summary,/UNTRUSTED|token|[/\\]/);
});

test('缺少固定测试入口需修复',onlyMac,async t=>{
  const {cwd}=sample(t,null);
  const result=await checkJava({cwd});
  assert.equal(result.status,'fix');
  assert.match(result.summary,/SmokeTest\.java/);
});

test('拒绝软链接和硬链接，无越界读写',onlyMac,async t=>{
  const {cwd,source}=sample(t);
  const link=join(cwd,'src/test/java/Alias.java');
  symlinkSync(source,link);
  assert.match((await checkJava({cwd})).summary,/链接/);
  const second=sample(t);
  linkSync(second.source,join(second.cwd,'src/test/java/Alias.java'));
  assert.match((await checkJava({cwd:second.cwd})).summary,/链接/);
});

test('访问工作区、执行子进程和其他端口都会被拒绝',onlyMac,async t=>{
  const {cwd,entry}=sample(t);
  const marker=join(cwd,'marker');
  writeFileSync(marker,'UNTRUSTED');
  writeFileSync(entry,`public class SmokeTest {
    public static void main(String[] args) throws Exception {
        var path = java.nio.file.Path.of(${JSON.stringify(marker)});
        try {
            java.nio.file.Files.readString(path);
            throw new AssertionError();
        } catch (SecurityException | java.io.IOException expected) { }
        try {
            java.nio.file.Files.writeString(path.resolveSibling("output"), "test");
            throw new AssertionError();
        } catch (SecurityException | java.io.IOException expected) { }
        try {
            new ProcessBuilder("/usr/bin/true").start();
            throw new AssertionError();
        } catch (SecurityException | java.io.IOException expected) { }
        try (var socket = new java.net.Socket("127.0.0.1", 1)) {
            throw new AssertionError();
        } catch (SecurityException expected) { }
    }
}`);
  const result=await checkJava({cwd});
  assert.equal(result.status,'pass',result.summary);
  assert.equal(existsSync(join(cwd,'output')),false);
});

test('取消检查会中止任务',onlyMac,async t=>{
  const {cwd}=sample(t,'Thread.sleep(60000);');
  const result=await checkJava({cwd,signal:AbortSignal.timeout(1000)});
  assert.equal(result.status,'skip');
  assert.match(result.summary,/取消/);
});

test('未关闭的测试进程超时返回 fix',onlyMac,async t=>{
  const {cwd}=sample(t,'Thread.sleep(60000);');
  const result=await checkJava({cwd});
  assert.equal(result.status,'fix',result.summary);
  assert.match(result.summary,/超时/);
});

test('测试辅助类不能充当服务端依赖',onlyMac,async t=>{
  const {cwd,source}=sample(t);
  writeFileSync(source,'class Sample { SmokeTest helper; }');
  const result=await checkJava({cwd});
  assert.equal(result.status,'fix',result.summary);
  assert.match(result.summary,/Sample\.java:1:\d+ 找不到符号/);
});

test('超量输出终止并丢弃全部原文',onlyMac,async t=>{
  const {cwd}=sample(t,'System.out.print("UNTRUSTED".repeat(20000));');
  const result=await checkJava({cwd});
  assert.equal(result.status,'fix',result.summary);
  assert.match(result.summary,/输出过多/);
  assert.doesNotMatch(result.summary,/UNTRUSTED/);
});

test('隔离 JVM 可收紧临时文件权限并结束自己的线程池',onlyMac,async t=>{
  const {cwd}=sample(t,`
        var file=java.nio.file.Files.createTempFile("local", ".txt");
        var owner=java.nio.file.attribute.PosixFilePermissions.fromString("rw-------");
        java.nio.file.Files.setPosixFilePermissions(file,owner);
        assert java.nio.file.Files.getPosixFilePermissions(file).equals(owner);
        var executor=java.util.concurrent.Executors.newFixedThreadPool(1);
        try { assert executor.submit(()->42).get()==42; } finally { executor.shutdownNow(); }
  `);
  const r=await checkJava({cwd});
  assert.equal(r.status,'pass',r.summary);
});
test('服务线程残留掩盖断言失败时报告主线程故障位置',onlyMac,async t=>{
  const {cwd}=sample(t,`
        var pool=java.util.concurrent.Executors.newFixedThreadPool(1);
        pool.submit(()->1).get();
        assert false : "sensitive-value";
  `);
  const r=await checkJava({cwd});
  assert.equal(r.status,'fix');
  assert.match(r.summary,/SmokeTest.java:\d+ AssertionError/);
  assert.doesNotMatch(r.summary,/sensitive-value/);
});
