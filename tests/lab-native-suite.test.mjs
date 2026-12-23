import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {hash,store} from '../steer-engine-management/lab/files.mjs';
import {touchPlan,replayTouch,validScreens} from '../steer-engine-management/lab/ios-touch.mjs';
import {parseNativeSuite} from '../steer-engine-management/lab/native-suite.mjs';

const fixture={repo:'album',bundle:'invalid.album',simulator:randomUUID(),dedicated:true,
  steps:[['tap','new'],['button','cancel']]};
const cases=[{name:'相册首页',steps:[['visible','Album']]},
  {name:'编辑',steps:[['scrollTo','edit'],['tap','edit'],['input','title','Sample'],['value','title','Sample'],
    ['reopen'],['label','saved-title','Sample']]}];
const suite=parseNativeSuite('简介\nLAB '+JSON.stringify({cases}));
const repos=[{path:'album',tool:'ios'}];
function mock(t){
  const home=realpathSync.native(mkdtempSync(join(tmpdir(),'native-suite-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const id=randomUUID();
  store(join(home,'ios-ui-'+id+'.json'),fixture);
  return {home,id};
}

test('只接受有限动作、唯一场景名和实际断言，不允许设备指令、脚本、链接、空结尾或超长步骤',()=>{
  assert.deepEqual(suite,{cases});
  const invalid=[{simulator:'other',cases},{cases:[]},{cases:[cases[0],cases[0]]},{cases:[{...cases[0],script:'x'}]},
    ...[[['tap','button']], [['visible','x\ny']], [['shell','run'],['button','button']], [['__proto__','foo']],
      [['input','title','https://untrusted.example'],['value','title','ok']], Array(33).fill(['visible','x'])].map(steps=>({cases:[{name:'name',steps}]}))];
  for(const value of invalid)assert.throws(()=>parseNativeSuite(JSON.stringify(value)));
});

test('沿用私有授权和旧回归，不能越过设备与仓库绑定',t=>{
  const {home,id}=mock(t);
  assert.equal(touchPlan(home,randomUUID(),repos),undefined);
  assert.throws(()=>touchPlan(home,randomUUID(),repos,suite));
  assert.throws(()=>touchPlan(home,id,[repos[0],repos[0]],suite));
  const original=touchPlan(home,id,repos);
  const extended=touchPlan(home,id,repos,{...suite,bundle:'dangerous',simulator:'booted'});
  assert.equal(extended.bundle,fixture.bundle);
  assert.equal(extended.simulator,original.simulator);
  assert.deepEqual(original.steps,fixture.steps);
  assert.deepEqual(extended.steps,[...fixture.steps,...cases.flatMap(c=>c.steps)]);
  assert.deepEqual(extended.cases.map(c=>c.start),[2,3]);
  assert.ok(!JSON.stringify(extended).includes(home));
  assert.ok(validScreens(home,id,original,undefined));
  assert.ok(!validScreens(home,id,extended,undefined));
});

test('有序回执还须匹配本轮授权设备、所有场景名称和真实附件，篡改即失效',async t=>{
  const {home,id}=mock(t);
  const plan=touchPlan(home,id,repos,suite);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  let receipt,mode='ok';
  async function run(root,cmd,args){
    if(args[1]==='list')return {code:0,log:JSON.stringify({devices:{'com.apple.CoreSimulator.SimRuntime.iOS-18':[
      {udid:plan.simulator,state:'Booted',isAvailable:true}]}})};
    if(args[1]==='install')return {code:0};
    if(cmd==='xcodebuild'){
      const encoded=readFileSync(join(root,'Touch.swift'),'utf8').match(/base64Encoded: "([^"]+)"/)[1];
      const data=JSON.parse(Buffer.from(encoded,'base64'));
      assert.deepEqual(data.starts,[2,3]);
      receipt=data.receipt;
      const marker='STEER_TOUCH_'+receipt+'_';
      const marks=data.steps.map((_,i)=>marker+'STEP_'+(i+1)+' ');
      if(mode==='fix')return {code:65,log:marks.slice(0,4).join('')+'testJourney error: failure'};
      return {code:0,log:marks.join('')+marker+'DONE'};
    }
    assert.equal(args[0],'xcresulttool');
    const output=args.at(-1);
    mkdirSync(output);
    const attachments=cases.map((_,i)=>{
      const exportedFileName=randomUUID()+'.png';
      writeFileSync(join(output,exportedFileName),png);
      return {deviceId:mode==='bad-device'?randomUUID():plan.simulator,exportedFileName,isAssociatedWithFailure:false,
        suggestedHumanReadableName:'Steer-'+(mode==='old'?randomUUID():receipt)+'-'+i+'-proof_0_'+randomUUID()+'.png'};
    });
    if(mode==='partial')attachments.pop();
    if(mode==='unsafe')attachments[0].exportedFileName='../other.png';
    if(mode==='duplicate')attachments.push(attachments[0]);
    store(join(output,'manifest.json'),[{attachments}]);
    return {code:0};
  }
  const replay=()=>replayTouch({plan,app:'Album.app',bundleId:plan.bundle,run});
  const reply=await replay();
  assert.equal(reply.status,'pass',reply.summary);
  assert.deepEqual(reply.screens.map(row=>row.name),cases.map(row=>row.name));
  assert.equal(reply.digest,hash(JSON.stringify(plan.steps)));
  assert.ok(validScreens(home,id,plan,reply));
  assert.ok(!validScreens(home,id,plan,{screens:reply.screens.toReversed()}));
  for(mode of ['bad-device','old','partial','unsafe','duplicate'])assert.equal((await replay()).status,'skip',mode);
  mode='fix';
  assert.match((await replay()).summary,/场景「编辑」第 1 步/);
  writeFileSync(join(home,'tasks',id,reply.screens[0].file),'changed');
  assert.ok(!validScreens(home,id,plan,reply));
});
