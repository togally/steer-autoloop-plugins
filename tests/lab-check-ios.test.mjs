import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir,mkdtemp,readFile,readdir,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {checkIOS} from '../steer-engine-management/lab/check-ios.mjs';

const apple={skip:process.platform!=='darwin'&&'没有 Apple 工具'};
const project=`// !$*UTF8*$!
{ objects = {
  A = { isa = PBXProject; targets = ( B, ); };
  B = { isa = PBXNativeTarget; productType = "com.apple.product-type.application"; buildPhases = ( C, ); };
  C = { isa = PBXSourcesBuildPhase; files = (); };
}; rootObject = A; }`;
const main=`import SwiftUI
@main struct Sample: App {
  var body: some Scene { WindowGroup { Panel() } }
}`;
async function sample(t){
  const cwd=await mkdtemp(join(tmpdir(),'ios-check-test-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  async function put(name,content){
    const file=join(cwd,name);
    await mkdir(join(file,'..'),{recursive:true});
    await writeFile(file,content);
  }
  const pbx='Example.xcodeproj/project.pbxproj';
  await put(pbx,project);
  await put('Sources/Sample.swift',main);
  await put('Sources/Panel.swift',`import SwiftUI
struct Panel: View {
  @State private var label = "Hello"
  var body: some View { Text(label) }
}
#Preview { Panel() }`);
  return {cwd,pbx,put,check:()=>checkIOS({cwd})};
}

test('主动取消或缺少 Apple 工具时明确标为未实测',async()=>{
  const result=await checkIOS({cwd:'.',signal:AbortSignal.abort()});
  assert.equal(result.status,'skip');
  assert.match(result.summary,/取消/);
  if(process.platform!=='darwin')assert.equal((await checkIOS({cwd:'.'})).status,'skip');
});

test('空工程、多个工程、无效 plist 及源码链接均不通过',apple,async t=>{
  const {cwd,check,pbx,put}=await sample(t);
  await put(pbx,'{broken');
  assert.equal((await check()).status,'fix');
  await put('Extra.xcodeproj/project.pbxproj',project);
  assert.match((await check()).summary,/仅允许一个/);
  await rm(join(cwd,'Extra.xcodeproj'),{recursive:true});
  await rm(join(cwd,pbx));
  assert.match((await check()).summary,/仅允许一个/);
  await put(pbx,project);
  await symlink(join(cwd,'Sources/Sample.swift'),join(cwd,'Linked.swift'));
  assert.match((await check()).summary,/链接/);
});

test('脚本、构建工具覆盖、越界引用在类型检查前被拒绝',apple,async t=>{
  const {check,pbx,put}=await sample(t);
  for(const property of ['isa = PBXShellScriptBuildPhase; shellScript = "exit 0"',
    'isa = PBXFileReference; path = "../outside.sh"',
    'isa = XCBuildConfiguration; buildSettings = { SWIFT_EXEC = "/bin/false"; }']){
    await put(pbx,project.replace('isa = PBXSourcesBuildPhase',property));
    const result=await check();
    assert.equal(result.status,'fix',result.summary);
    assert.match(result.summary,/脚本|越界/);
  }
});

test('SwiftUI 跨文件类型检查只读取应用源码，保留原仓库',apple,async t=>{
  const {cwd,put,check}=await sample(t);
  for(const dir of ['Tests','ExampleUITests','Pods','build','.build'])
    await put(dir+'/Broken.swift','#error("excluded")');
  await put('notes.txt','非源码不参与编译');
  const before=await readdir(cwd,{recursive:true});
  const result=await check();
  if(result.status==='skip')return t.skip(result.summary);
  assert.equal(result.status,'pass',result.summary);
  assert.match(result.summary,/2 个 Swift/);
  assert.deepEqual(await readdir(cwd,{recursive:true}),before);
  assert.equal(await readFile(join(cwd,'Sources/Sample.swift'),'utf8'),main);
});

test('中途取消检查时结束子进程并返回未实测',apple,async t=>{
  const {cwd}=await sample(t);
  const result=await checkIOS({cwd,signal:AbortSignal.timeout(200)});
  assert.equal(result.status,'skip');
  assert.match(result.summary,/取消/);
});

test('编译报错只提供本地文件名及行列，隐藏源码、凭据和机器路径',apple,async t=>{
  const {check,put}=await sample(t);
  await put('Sources/Broken.swift','import SwiftUI\n#error("fake_token_X1 /private/secret")\nlet value: Int = "secret"');
  const result=await check();
  if(result.status==='skip')return t.skip(result.summary);
  assert.equal(result.status,'fix');
  assert.match(result.summary,/Broken\.swift:2:/);
  assert.doesNotMatch(result.summary,/token|secret|\/|private|#error/);
  assert.ok(result.summary.length<=1600);
});
