import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {deflateSync,crc32} from 'node:zlib';
import {preflight} from '../steer-engine-management/lab/release.mjs';

function rgbIcon(){
  const n=v=>{const b=Buffer.alloc(4);b.writeUInt32BE(v);return b;};
  const chunk=(key,bytes)=>Buffer.concat([n(bytes.length),Buffer.from(key),bytes,n(crc32(Buffer.concat([Buffer.from(key),bytes])))]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),
    chunk('IHDR',Buffer.concat([n(1024),n(1024),Buffer.from([8,2,0,0,0])])),
    chunk('IDAT',deflateSync(Buffer.alloc(1024*3073))),chunk('IEND',Buffer.alloc(0))]);
}

test('隔离的真实 Xcode Release 预检，禁用配置更新和签名',{skip:process.platform!=='darwin'||process.env.STEER_TEST_XCODE!=='1'},async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'release-preflight-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const cwd=join(home,'src'),project=join(cwd,'Hello.xcodeproj'),schemes=join(project,'xcshareddata','xcschemes');
  const catalog=join(cwd,'Images.xcassets'),icon=join(catalog,'AppIcon.appiconset');
  mkdirSync(schemes,{recursive:true});mkdirSync(icon,{recursive:true});
  writeFileSync(join(cwd,'Main.swift'),'import SwiftUI\n@main struct Hello:App {var body:some Scene {WindowGroup {Text("OK")}}}');
  writeFileSync(join(icon,'Release.png'),rgbIcon());
  const info={author:'xcode',version:1};
  writeFileSync(join(catalog,'Contents.json'),JSON.stringify({info}));
  writeFileSync(join(icon,'Contents.json'),JSON.stringify({info,images:[
    {idiom:'universal',platform:'ios',size:'1024x1024',filename:'Release.png'}]}));
  const objects={};
  const add=(isa,data)=>{
    const id=(Object.keys(objects).length+1).toString(16).padStart(24,'B');
    objects[id]={isa,...data};
    return id;
  };
  const source=add('PBXFileReference',{path:'Main.swift',sourceTree:'<group>',lastKnownFileType:'sourcecode.swift'});
  const asset=add('PBXFileReference',{path:'Images.xcassets',sourceTree:'<group>',lastKnownFileType:'folder.assetcatalog'});
  const app=add('PBXFileReference',{path:'Hello.app',sourceTree:'BUILT_PRODUCTS_DIR',explicitFileType:'wrapper.application'});
  const group=add('PBXGroup',{name:'Products',sourceTree:'<group>',children:[app]});
  const mainGroup=add('PBXGroup',{sourceTree:'<group>',children:[source,asset,group]});
  const phase=(isa,fileRef)=>add(isa,{buildActionMask:'2147483647',files:[add('PBXBuildFile',{fileRef})],runOnlyForDeploymentPostprocessing:'0'});
  const build=buildSettings=>add('XCConfigurationList',{buildConfigurations:[add('XCBuildConfiguration',{name:'Release',buildSettings})],defaultConfigurationName:'Release'});
  const target=add('PBXNativeTarget',{buildConfigurationList:build({SWIFT_VERSION:'5.0',PRODUCT_BUNDLE_IDENTIFIER:'invalid.example.hello',
    PRODUCT_NAME:'Hello',GENERATE_INFOPLIST_FILE:'YES',ASSETCATALOG_COMPILER_APPICON_NAME:'AppIcon',CURRENT_PROJECT_VERSION:'7',
    MARKETING_VERSION:'1.0',TARGETED_DEVICE_FAMILY:'1'}),name:'Hello',buildPhases:[phase('PBXSourcesBuildPhase',source),
      phase('PBXResourcesBuildPhase',asset)],buildRules:[],dependencies:[],productName:'Hello',productReference:app,productType:'com.apple.product-type.application'});
  const rootObject=add('PBXProject',{buildConfigurationList:build({SDKROOT:'iphoneos',IPHONEOS_DEPLOYMENT_TARGET:'17.0'}),compatibilityVersion:'Xcode 14.0',
    developmentRegion:'en',knownRegions:['en','Base'],mainGroup,productRefGroup:group,targets:[target]});
  writeFileSync(join(project,'project.pbxproj'),JSON.stringify({archiveVersion:'1',classes:{},objectVersion:'56',objects,rootObject}));
  writeFileSync(join(schemes,'Hello.xcscheme'),'<Scheme><BuildAction><BuildActionEntries><BuildActionEntry><BuildableReference BlueprintIdentifier="'+target+
    '" ReferencedContainer="container:Hello.xcodeproj"/></BuildActionEntry></BuildActionEntries></BuildAction></Scheme>');
  assert.deepEqual(await preflight(cwd,join(home,'work'),{bundle:'invalid.example.hello',marketing:'1.0',build:'7'}),{converted:[]});
});
