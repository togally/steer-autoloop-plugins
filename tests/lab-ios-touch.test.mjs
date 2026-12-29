import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import {validateTouch,replayTouch,describeTouch} from '../steer-engine-management/lab/ios-touch.mjs';

const input={repo:'album-ios',bundle:'invalid.album',simulator:randomUUID(),dedicated:true,
  steps:[['tap','新建'],['input','文字','Test'],['value','文字','Test']]};
test('失败说明区分按钮可见与点击，不把后续未执行步骤当作失败原因',()=>{
  const summary=describeTouch([['button','退出'],['tap','保存'],['tap','继续'],['visible','结果']],3);
  assert.match(summary,/已通过第 1 步 仅检查按钮存在，不点击 "退出"/);
  assert.match(summary,/已通过第 2 步 点击按钮 "保存"/);
  assert.match(summary,/未通过第 3 步 点击按钮 "继续"/);
  assert.doesNotMatch(summary,/结果|点击按钮 "退出"/);
});
test('专用设备、有限操作和结束断言都必须存在',()=>{
  for(const row of [{simulator:'booted'},{dedicated:false},{steps:[['tap','打开']]},{steps:[['button','主页']]},
    {steps:[['tap','新建'],['shell','命令'],['visible','结果']]},{steps:[['tap','a'],['button','x\n']]}])
    assert.throws(()=>validateTouch({...input,...row}));
});
test('模拟器回执只接受本轮有序执行全部步骤，异常不能变成通过或带出原始日志',async()=>{
  const plan=validateTouch(input);
  let mode='ok',attempts=0;
  async function run(cwd,command,args){
    if(args[1]==='list')return {code:0,log:JSON.stringify({devices:{'com.apple.CoreSimulator.SimRuntime.iOS-19-1':[
      {udid:plan.simulator,state:'Booted',isAvailable:mode!=='offline'}]}})};
    if(args[1]==='install'){attempts++;assert.equal(args[2],plan.simulator);return {code:0};}
    assert.equal(command,'xcodebuild');
    const code=readFileSync(join(cwd,'Touch.swift'),'utf8');
    const encoded=code.match(/base64Encoded: "([^"]+)"/)[1];
    const {receipt,steps}=JSON.parse(Buffer.from(encoded,'base64'));
    assert.deepEqual(steps,input.steps);
    const mark='STEER_TOUCH_'+receipt+'_';
    if(mode==='fail')return {code:65,log:mark+'STEP_1 '+mark+'STEP_2 testJourney error: secret_log'};
    if(mode==='order')return {code:65,log:mark+'STEP_3 testJourney error: secret_log'};
    return {code:0,log:[1,2,mode==='ok'?3:1].map(i=>mark+'STEP_'+i).join(' ')+mark+'DONE'};
  }
  const replay=(bundleId=plan.bundle)=>replayTouch({plan,app:'album.app',bundleId,run});
  const mismatch=await replay('another.app');
  assert.equal(mismatch.status,'skip');assert.equal(mismatch.integrityFailure,true);
  mode='offline';const absent=await replay();
  assert.equal(absent.status,'skip');assert.equal(absent.integrityFailure,undefined);assert.equal(attempts,0);
  for(mode of ['incomplete','order']){
    const invalid=await replay();
    assert.equal(invalid.status,'skip');assert.equal(invalid.integrityFailure,true);
  }
  mode='fail';const failed=await replay();assert.equal(failed.status,'fix');
  assert.match(failed.summary,/第 2 步/);assert.doesNotMatch(failed.summary,/secret_log/);
  mode='ok';assert.equal((await replay()).status,'pass');
});
