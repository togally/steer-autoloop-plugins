import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {store} from '../steer-engine-management/lab/files.mjs';
import {touchPlan,replayTouch,validScreens} from '../steer-engine-management/lab/ios-touch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdirSync,mkdtempSync,writeFileSync,rmSync,realpathSync} from 'node:fs';
import {buildIOS} from '../steer-engine-management/lab/ios-build.mjs';

test('真实模拟器验证新增操作、重启和关键页面实拍',{skip:process.platform!=='darwin'||process.env.STEER_TEST_TOUCH!=='1'},async t=>{
  const base=realpathSync(mkdtempSync(join(tmpdir(),'lab-sim-')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const cwd=join(base,'src'),project=join(cwd,'Fixture.xcodeproj');
  const schemes=join(project,'xcshareddata','xcschemes');
  mkdirSync(schemes,{recursive:true});
  writeFileSync(join(cwd,'Main.swift'),'import SwiftUI\n@main struct Fixture:App {var body:some Scene {WindowGroup {VStack { Text("Library"); Button("Add", action: {}).accessibilityIdentifier("test-add") }}}}');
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
  const simulator=execFileSync('/usr/bin/xcrun',['simctl','create','SteerNativeSmoke-'+randomUUID().slice(0,8),'com.apple.CoreSimulator.SimDeviceType.iPhone-17e'],{encoding:'utf8'}).trim();
  t.after(()=>{
    try{execFileSync('/usr/bin/xcrun',['simctl','shutdown',simulator]);}
    finally{execFileSync('/usr/bin/xcrun',['simctl','delete',simulator]);}
  });
  execFileSync('/usr/bin/xcrun',['simctl','bootstatus',simulator,'-b'],{timeout:120000});
  const id=randomUUID(),repo='example-ios';
  store(join(base,'ios-ui-'+id+'.json'),{simulator,bundle:result.bundleId,repo,dedicated:true,steps:[['tap','test-add'],['visible','Library']]});
  const plan=touchPlan(base,id,[{path:repo,tool:'ios'}],{cases:[
    {name:'首页',steps:[['button','test-add']]},
    {name:'详情',steps:[['scrollTo','test-add'],['tap','test-add'],['reopen'],['label','test-add','Add']]}
  ]});
  const reply=await replayTouch({plan,app:result.app,bundleId:result.bundleId});
  assert.equal(reply.status,'pass',reply.summary);
  assert.equal(reply.screens.length,2);
  assert.equal(validScreens(base,id,plan,reply),true);

});
