import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdirSync,mkdtempSync,writeFileSync,rmSync,realpathSync} from 'node:fs';
import {buildIOS} from '../steer-engine-management/lab/ios-build.mjs';

test('独立最小应用可用本机 Xcode 构建模拟器成果，不触发签名',{skip:process.platform!=='darwin'||process.env.STEER_TEST_XCODE!=='1'},async t=>{
  const base=realpathSync(mkdtempSync(join(tmpdir(),'lab-sim-')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const cwd=join(base,'src'),project=join(cwd,'Fixture.xcodeproj');
  const schemes=join(project,'xcshareddata','xcschemes');
  mkdirSync(schemes,{recursive:true});
  writeFileSync(join(cwd,'Main.swift'),'import SwiftUI\n@main struct Fixture:App {var body:some Scene {WindowGroup {Text("Test")}}}');
  const objects={};
  const add=(isa,data)=>{
    const key=(Object.keys(objects).length+1).toString(16).padStart(24,'A');
    objects[key]={isa,...data};
    return key;
  };
  const source=add('PBXFileReference',{path:'Main.swift',sourceTree:'<group>',lastKnownFileType:'sourcecode.swift'});
  const app=add('PBXFileReference',{path:'Fixture.app',sourceTree:'BUILT_PRODUCTS_DIR',explicitFileType:'wrapper.application'});
  const group=add('PBXGroup',{name:'Products',sourceTree:'<group>',children:[app]});
  const mainGroup=add('PBXGroup',{sourceTree:'<group>',children:[source,group]});
  const phase=add('PBXSourcesBuildPhase',{buildActionMask:'2147483647',files:[add('PBXBuildFile',{fileRef:source})],runOnlyForDeploymentPostprocessing:'0'});
  const build=buildSettings=>add('XCConfigurationList',{buildConfigurations:[add('XCBuildConfiguration',{name:'Debug',buildSettings})],defaultConfigurationName:'Debug'});
  const target=add('PBXNativeTarget',{buildConfigurationList:build({SWIFT_VERSION:'5.0',PRODUCT_BUNDLE_IDENTIFIER:'invalid.example.fixture',PRODUCT_NAME:'Fixture',GENERATE_INFOPLIST_FILE:'YES'}),name:'Fixture',buildPhases:[phase],buildRules:[],dependencies:[],productName:'Fixture',productReference:app,productType:'com.apple.product-type.application'});
  const rootObject=add('PBXProject',{buildConfigurationList:build({SDKROOT:'iphoneos',IPHONEOS_DEPLOYMENT_TARGET:'17.0'}),compatibilityVersion:'Xcode 14.0',developmentRegion:'en',knownRegions:['en','Base'],mainGroup,productRefGroup:group,targets:[target]});
  writeFileSync(join(project,'project.pbxproj'),JSON.stringify({archiveVersion:'1',classes:{},objectVersion:'56',objects,rootObject}));
  writeFileSync(join(schemes,'Fixture.xcscheme'),'<Scheme><BuildAction><BuildActionEntries><BuildActionEntry><BuildableReference BlueprintIdentifier="'+target+'" ReferencedContainer="container:Fixture.xcodeproj"/></BuildActionEntry></BuildActionEntries></BuildAction></Scheme>');
  const result=await buildIOS({cwd,out:join(base,'out')});
  assert.equal(result.status,'pass',result.summary);
  assert.equal(result.bundleId,'invalid.example.fixture');
  assert.equal(result.ipa,null);
});
