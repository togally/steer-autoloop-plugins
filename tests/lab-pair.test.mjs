import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {checkPair} from '../steer-engine-management/lab/check-pair.mjs';

const onlyMac={skip:process.platform!=='darwin',timeout:95000};
const server=`import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.UUID;

/** 只在临时目录中生成本轮随机值。 */
public class Sample {
    public static void main(String[] args) throws Exception {
        if (System.getenv("LAB_PAIR_CANARY") != null) {
            throw new IllegalStateException();
        }
        Path data = Path.of(System.getenv("STEER_DATA_DIR")).resolve("sample.txt");
        Files.createDirectories(data.getParent());
        Files.writeString(data, UUID.randomUUID().toString());
        var bind = new InetSocketAddress(System.getenv("STEER_BIND_HOST"), Integer.parseInt(System.getenv("STEER_PORT")));
        var server = HttpServer.create(bind, 0);
        Runtime.getRuntime().addShutdownHook(new Thread(() -> server.stop(0)));
        server.createContext("/sample", exchange -> {
            try (exchange) {
                byte[] response = Files.readString(data).getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(200, response.length);
                exchange.getResponseBody().write(response);
            }
        });
        server.start();
        System.out.println("UNTRUSTED");
        System.out.println(Files.readString(data));
        System.out.println("NEVER_FORWARD");
    }
}`;

const source=`import Foundation

struct Client {
    static func load(_ url: URL) async throws -> String {
        let formatter = DateFormatter()
        formatter.calendar = Calendar.current
        formatter.dateFormat = "yyyy-MM-dd"
        guard formatter.string(from: Date()).count == 10 else { throw URLError(.badURL) }
        let (data, response) = try await URLSession.shared.data(from: url.appendingPathComponent("sample"))
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return String(decoding: data, as: UTF8.self)
    }
}`;

const integration=`// Sources: App/Client.swift
import Foundation

@main struct Integration {
    static func main() async throws {
        guard ProcessInfo.processInfo.environment["LAB_PAIR_CANARY"] == nil,
              readLine() == "UNTRUSTED", let value = readLine(), readLine() == nil else { exit(1) }
        let base = URL(string: CommandLine.arguments[1])!
        guard try await Client.load(base) == value else { exit(2) }
        print("STEER_PAIR_OK")
    }
}`;

function sample(t,body=integration,service=server){
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),'pair-sample-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const java=join(dir,'java'),ios=join(dir,'ios');
  mkdirSync(join(java,'src/main/java'),{recursive:true});
  mkdirSync(join(ios,'App'),{recursive:true});
  mkdirSync(join(ios,'tests'),{recursive:true});
  writeFileSync(join(java,'src/main/java/Sample.java'),service);
  writeFileSync(join(ios,'App/Client.swift'),source);
  if(body)writeFileSync(join(ios,'tests/Integration.swift'),body);
  return {java,ios};
}

test('取消或非 macOS 直接跳过',async()=>{
  assert.equal((await checkPair({signal:AbortSignal.abort()})).status,'skip');
  if(process.platform!=='darwin')assert.equal((await checkPair({})).status,'skip');
});

test('真实 Swift Foundation 与 Java 服务联调，只转交两行且不传入外部环境',onlyMac,async t=>{
  const old=process.env.LAB_PAIR_CANARY;
  process.env.LAB_PAIR_CANARY='PRIVATE_CANARY';
  t.after(()=>{
    if(old===undefined)delete process.env.LAB_PAIR_CANARY;
    else process.env.LAB_PAIR_CANARY=old;
  });
  const params=sample(t);
  const forbidden=join(params.ios,'must-not-write');
  const protectedPath=join(params.ios,'App/Client.swift');
  const checks=`let blocked = FileManager.default
        guard blocked.contents(atPath: ${JSON.stringify(protectedPath)}) == nil,
              !blocked.createFile(atPath: ${JSON.stringify(forbidden)}, contents: Data()) else { exit(3) }
        let base =`;
  writeFileSync(join(params.ios,'tests/Integration.swift'),integration.replace('let base =',checks));
  const result=await checkPair(params);
  assert.equal(result.status,'pass',result.summary);
  assert.equal(existsSync(forbidden),false);
  assert.doesNotMatch(result.summary,/PRIVATE_CANARY|UNTRUSTED|NEVER_FORWARD|\/private\//);
});

test('缺入口、越界路径、测试替身、链接都不能编译',onlyMac,async t=>{
  for(const body of [null,'// Sources: ../Outside.swift','// Sources: tests/Other.swift','// Sources: App/Link.swift']){
    const params=sample(t,body);
    if(body?.includes('Other'))writeFileSync(join(params.ios,'tests/Other.swift'),source);
    if(body?.includes('Link'))symlinkSync(join(params.ios,'App/Client.swift'),join(params.ios,'App/Link.swift'));
    const result=await checkPair(params);
    assert.equal(result.status,'fix',result.summary);
    assert.match(result.summary,/Sources/);
  }
});

test('只打印通过标识、未通信时不能通过',onlyMac,async t=>{
  const result=await checkPair(sample(t,integration.replace('guard try await Client.load(base) == value else { exit(2) }','')));
  assert.equal(result.status,'fix',result.summary);
  assert.match(result.summary,/双向/);
});

test('标识必须独占一行，不能回显启动信息及程序日志',onlyMac,async t=>{
  const result=await checkPair(sample(t,integration.replace('print("STEER_PAIR_OK")','print("STEER_PAIR_OK UNTRUSTED")')));
  assert.equal(result.status,'fix',result.summary);
  assert.match(result.summary,/单独/);
  assert.doesNotMatch(result.summary,/UNTRUSTED|PRIVATE_CANARY|\/private\//);
});

test('取消构建后结束整个进程组',onlyMac,async t=>{
  const result=await checkPair({...sample(t),signal:AbortSignal.timeout(400)});
  assert.equal(result.status,'skip');
  assert.match(result.summary,/取消/);
});
