import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {mkdir,mkdtemp,readFile,readdir,rm,symlink,writeFile} from 'node:fs/promises';
import os from 'node:os';
import {basename,dirname,join} from 'node:path';
import {buildIOS} from '../steer-engine-management/lab/ios-build.mjs';

const team='TEST123456',udid='12345678-0123456789ABCDEF',bundleId='example.lab.hello';
const scheme=`<Scheme><BuildAction><BuildActionEntries>
<BuildActionEntry buildForRunning="YES"><BuildableReference BlueprintIdentifier="APP" ReferencedContainer="container:Hello.xcodeproj"/>
</BuildActionEntry></BuildActionEntries></BuildAction></Scheme>`;
const signed={'application-identifier':team+'.'+bundleId,'com.apple.developer.team-identifier':team,
  'keychain-access-groups':[team+'.'+bundleId],'get-task-allow':true};
const project={rootObject:'ROOT',objects:{
  ROOT:{isa:'PBXProject',targets:['APP'],projectDirPath:''},
  APP:{isa:'PBXNativeTarget',name:'Hello',buildPhases:['SOURCES'],productType:'com.apple.product-type.application'},
  SOURCES:{isa:'PBXSourcesBuildPhase',files:[]},
  DEBUG:{isa:'XCBuildConfiguration',buildSettings:{PRODUCT_BUNDLE_IDENTIFIER:bundleId,
    LD_RUNPATH_SEARCH_PATHS:['$(inherited)','@executable_path/Frameworks'],PRODUCT_NAME:'$(TARGET_NAME)',
    SWIFT_VERSION:'5.0',SWIFT_OPTIMIZATION_LEVEL:'-Onone',IPHONEOS_DEPLOYMENT_TARGET:'17.0'}}
}};

// 不执行任何外部命令。所有签名、设备、工程和产物均为合成样例。
async function fixture(t){
  const tmp=await mkdtemp(join(os.tmpdir(),'worker-ios-fake-'));
  t.after(()=>rm(tmp,{recursive:true,force:true}));
  const cwd=join(tmp,'src'),out=join(tmp,'out'),folder=join(cwd,'Hello.xcodeproj');
  const pbx=join(folder,'project.pbxproj'),shared=join(folder,'xcshareddata','xcschemes','Example.xcscheme');
  await mkdir(dirname(shared),{recursive:true});
  await writeFile(pbx,JSON.stringify(project));
  await writeFile(shared,scheme);
  await writeFile(join(cwd,'Sample.swift'),'import SwiftUI');
  const calls=[],profile={
    DeveloperCertificates:'<array><data>'+Buffer.from('fake cert').toString('base64')+'</data></array>',
    TeamIdentifier:[team],ApplicationIdentifierPrefix:[team],Platform:['iOS'],ProvisionedDevices:[udid],
    ExpirationDate:'2099-01-01T00:00:00Z',
    Entitlements:{...signed,'application-identifier':team+'.*','keychain-access-groups':[team+'.*']}
  };
  const settings={signed,profile};
  async function respond(tool,args,options){
    if(tool===settings.fail)throw Error('模拟工具失败');
    if(tool==='plutil'){
      if(args[0]==='-extract'){
        const value=settings.profile[args[1]];
        return args[2]==='json'?JSON.stringify(value):value;
      }
      return readFile(args.at(-1),'utf8');
    }
    if(tool==='xcodebuild'){
      settings.onBuild?.();
      if(args.at(-1)==='build-for-testing'){
        await mkdir(join(args[args.indexOf('-derivedDataPath')+1],'Build','Products','HelloTests.xctest'),{recursive:true});
        return '';
      }
      const products=args.find(a=>a.startsWith('CONFIGURATION_BUILD_DIR=')).split('=')[1];
      const app=join(products,'Hello.app');
      const device=args.includes('iphoneos');
      await mkdir(app,{recursive:true});
      await writeFile(join(app,'Info.plist'),JSON.stringify({CFBundleIdentifier:bundleId,
        CFBundleExecutable:'Hello',CFBundlePackageType:'APPL',CFBundleSupportedPlatforms:[device?'iPhoneOS':'iPhoneSimulator']}));
      await writeFile(join(app,'Hello'),'synthetic',{mode:0o700});
      if(device)await writeFile(join(app,'embedded.mobileprovision'),'simulated');
      return '';
    }
    if(tool==='codesign'){
      if(args.includes('--extract-certificates'))await writeFile(join(options.cwd,'codesign0'),'fake cert');
      return args.includes('--display')?JSON.stringify(settings.signed):'';
    }
    if(tool==='security')await writeFile(args.at(-1),'simulated');
    else if(tool==='ditto')await writeFile(args.at(-1),'simulated');
    else if(tool!=='unzip'&&tool!=='diff')throw Error('未知命令');
    return '';
  }
  t.mock.method(os,'platform',()=> 'darwin');
  t.mock.method(childProcess,'spawn',(file,args,options)=>{
    const tool=basename(file);
    calls.push({tool,args,options});
    const proc=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough()});
    queueMicrotask(async()=>{
      let code=0;
      try{proc.stdout.end(await respond(tool,args,options));}
      catch{proc.stderr.end('/secret/Some.swift:3:9: error: private_token '+udid);code=1;}
      proc.emit('close',code);
    });
    return proc;
  });
  return {cwd,out,pbx,shared,calls,settings,build:args=>buildIOS({cwd,out,...args})};
}

test('模拟器自动选中共享 scheme，关闭签名并保留独立应用副本',async t=>{
  const {cwd,pbx,shared,calls,build}=await fixture(t);
  const res=await build();
  assert.equal(res.status,'pass',res.summary);
  assert.equal(res.bundleId,bundleId);
  assert.equal(res.ipa,null);
  assert.equal(await readFile(join(res.app,'Hello'),'utf8'),'synthetic');
  assert.deepEqual(await readdir(dirname(res.app)),['Hello.app']);
  const {args,options}=calls.find(x=>x.tool==='xcodebuild');
  assert.equal(args[args.indexOf('-scheme')+1],'Example');
  assert.ok(args.includes('Debug')&&args.includes('iphonesimulator')&&args.includes('CODE_SIGNING_ALLOWED=NO'));
  assert.ok(!args.includes('-allowProvisioningUpdates')&&!args.includes('-allowProvisioningDeviceRegistration'));
  assert.ok(!calls.some(x=>['security','codesign','ditto'].includes(x.tool)));
  assert.ok(!options.cwd.startsWith(cwd)&&!options.shell);
  assert.equal(await readFile(pbx,'utf8'),JSON.stringify(project));
  assert.equal(await readFile(shared,'utf8'),scheme);
});

test('未提供完整真机参数或显式布尔授权时不更新描述文件',async t=>{
  const {build,calls}=await fixture(t);
  for(const args of [{team},{udid},{allowProvisioning:true},{team,udid,allowProvisioning:'true'},{team:'a;ls',udid}]){
    assert.equal((await build(args)).status,'fix');
  }
  assert.equal(calls.length,0);
  assert.equal((await build({signal:AbortSignal.abort()})).status,'skip');
});

test('真机仅显式开启更新，签名和描述文件核对通过才封包',async t=>{
  const {build,calls}=await fixture(t);
  for(const allowProvisioning of [false,true]){
    calls.length=0;
    const res=await build({team,udid,allowProvisioning});
    assert.equal(res.status,'pass',res.summary);
    assert.equal(await readFile(res.ipa,'utf8'),'simulated');
    assert.equal(basename(dirname(res.app)),'Payload');
    const args=calls.find(x=>x.tool==='xcodebuild').args;
    assert.ok(args.includes('DEVELOPMENT_TEAM='+team)&&args.includes('iphoneos'));
    assert.equal(args.includes('-allowProvisioningUpdates'),allowProvisioning);
    assert.ok(!args.includes('-allowProvisioningDeviceRegistration'));
    assert.ok(calls.some(x=>x.tool==='codesign'&&x.args.includes('--verify')));
    assert.ok(calls.some(x=>x.tool==='security'));
    assert.equal(calls.at(-2).tool,'diff');
    assert.equal(calls.at(-1).tool,'codesign');
    assert.ok(calls.at(-1).args.at(-1).endsWith(join('Unpacked','Payload','Hello.app')));
  }
});

test('不可信工程、脚本、编译参数、外部引用和源码链接均在构建前拒绝',async t=>{
  const {build,pbx,shared,cwd,calls}=await fixture(t);
  for(const obj of [
    {isa:'PBXShellScriptBuildPhase',shellScript:'exit 0'},
    {isa:'XCLocalSwiftPackageReference',relativePath:'dep'},
    {isa:'PBXBuildFile',settings:{COMPILER_FLAGS:'-plugin'}},
    {isa:'PBXFileReference',path:'../../other'},
    {isa:'XCBuildConfiguration',buildSettings:{OTHER_SWIFT_FLAGS:'-plugin'}},
    {isa:'XCBuildConfiguration',buildSettings:{SWIFT_EXEC:'/bin/sh'}},
    {isa:'PBXNativeTarget',name:'Second'}
  ]){
    await writeFile(pbx,JSON.stringify({...project,objects:{...project.objects,X:obj}}));
    assert.equal((await build()).status,'fix');
  }
  await writeFile(pbx,JSON.stringify(project));
  await writeFile(shared,scheme.replace('<BuildAction>','<BuildAction><PreActions><ExecutionAction/></PreActions>'));
  assert.equal((await build()).status,'fix');
  await writeFile(shared,scheme.replace('container:Hello','container:Other'));
  assert.equal((await build()).status,'fix');
  await writeFile(shared,scheme);
  if(process.platform!=='win32'){
    await symlink(pbx,join(cwd,'Link.swift'));
    assert.equal((await build()).status,'fix');
  }
  assert.ok(calls.every(x=>x.tool==='plutil'));
});

test('描述文件与设备、团队、有效期或签名声明不符时清理产物',async t=>{
  const {build,settings,calls,out}=await fixture(t);
  const valid=settings.profile;
  for(const change of [{ProvisionedDevices:['other']},{TeamIdentifier:['other']},{Platform:['macOS']},
    {ExpirationDate:'2010-01-01'},{ApplicationIdentifierPrefix:['other']},{DeveloperCertificates:'<array/>'},
    {Entitlements:{...valid.Entitlements,'application-identifier':team+'.other.*'}},
    {Entitlements:{...valid.Entitlements,'get-task-allow':false}}]){
    settings.profile={...valid,...change};
    const res=await build({team,udid});
    assert.equal(res.status,'fix');
    assert.equal(res.app,null);
    assert.equal(res.ipa,null);
    assert.ok(!res.summary.includes(udid)&&!res.summary.includes(team));
    assert.deepEqual(await readdir(out),[]);
  }
  assert.ok(calls.every(x=>x.tool!=='ditto'));
});

test('工具失败或中途取消不泄露签名数据、错误源码和本机路径',async t=>{
  const {build,out,settings}=await fixture(t);
  for(const fail of ['xcodebuild','codesign','security','ditto','unzip','diff']){
    settings.fail=fail;
    const res=await build({team,udid});
    assert.equal(res.status,'fix');
    assert.ok(!res.summary.includes(udid)&&!res.summary.includes('token')&&!res.summary.includes('/secret'));
    assert.deepEqual(await readdir(out),[]);
  }
  const controller=new AbortController();
  settings.fail=null;
  settings.onBuild=()=>controller.abort();
  const res=await build({signal:controller.signal});
  assert.equal(res.status,'skip');
  assert.deepEqual(await readdir(out),[]);
});

test('模拟器编译单元测试，真机打包排除测试宿主且不放行其他目标',async t=>{
  const {pbx,shared,build,calls}=await fixture(t);
  const copy=structuredClone(project);
  copy.objects.ROOT.targets.push('UT');
  copy.objects.UT={isa:'PBXNativeTarget',name:'HelloTests',productType:'com.apple.product-type.bundle.unit-test',buildConfigurationList:'UTLIST'};
  copy.objects.UTLIST={isa:'XCConfigurationList',buildConfigurations:['UTDEBUG']};
  copy.objects.UTDEBUG={isa:'XCBuildConfiguration',buildSettings:{TEST_HOST:'$(BUILT_PRODUCTS_DIR)/Hello.app/Hello',BUNDLE_LOADER:'$(TEST_HOST)'}};
  await writeFile(pbx,JSON.stringify(copy));
  await writeFile(shared,scheme.replace('</Scheme>','<TestAction><BuildableReference BlueprintIdentifier="UT" ReferencedContainer="container:Hello.xcodeproj"/></TestAction></Scheme>'));
  const run=await build();
  assert.equal(run.status,'pass',run.summary);
  assert.equal(calls.filter(c=>c.tool==='xcodebuild'&&c.args.at(-1)==='build-for-testing').length,1);
  calls.length=0;
  assert.equal((await build({team,udid})).status,'pass');
  assert.equal(calls.filter(c=>c.tool==='xcodebuild').length,1);
  copy.objects.UT.productType='com.apple.product-type.application';
  await writeFile(pbx,JSON.stringify(copy));
  assert.equal((await build()).status,'fix');
});
