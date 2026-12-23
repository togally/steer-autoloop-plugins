import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {existsSync,mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {store} from '../steer-engine-management/lab/files.mjs';
import {appleClient} from '../steer-engine-management/lab/release-apple.mjs';
import {checkProduct,guard,submit} from '../steer-engine-management/lab/release-flow.mjs';
const spec={app:'7123456789',team:'TOOL123456',bundle:'org.example.reader',marketing:'1.0',build:'3',
  group:'1199df17-1111-4400-abcd-123456789012',candidate:'a'.repeat(64)};
const id='7c8fa000-2222-4444-aaaa-0123456789ab',buildId='7c8fa111-2222-4444-aaaa-0123456789ab';
const info={CFBundleIdentifier:spec.bundle,CFBundleVersion:'3',CFBundleShortVersionString:'1.0'};
function setup(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'release-test-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const auth=join(home,'release-'+id+'.json');
  const grant=extra=>store(auth,{...spec,action:'upload-internal-testflight',task:id,expires:'2099-01-01T00:00:00Z',...extra});
  const calls={uploads:0,posts:0,reads:0};
  const fixture={state:'VALID',visible:true,group:true,prior:'2',auto:false};
  const apple=appleClient(spec,async(url,body)=>{
    const {pathname}=new URL(url);
    assert.equal(new URL(url).origin,'https://api.appstoreconnect.apple.com');
    if(body){
      calls.posts++;
      assert.equal(pathname,'/v1/betaGroups/'+spec.group+'/relationships/builds');
      assert.deepEqual(body,{data:[{type:'builds',id:buildId}]});
      if(fixture.postTimeout)throw Error('模拟写入超时');
      return;
    }
    calls.reads++;
    if(pathname==='/v1/apps/'+spec.app)return {data:{id:spec.app,type:'apps',attributes:{bundleId:spec.bundle}}};
    if(pathname==='/v1/apps/'+spec.app+'/betaGroups')return {data:[
      {type:'betaGroups',id:spec.group,attributes:{isInternalGroup:fixture.group}},
      {type:'betaGroups',id:'other',attributes:{isInternalGroup:true,hasAccessToAllBuilds:fixture.auto}}]};
    if(pathname==='/v1/builds')return {
      data:[{type:'builds',id:buildId,attributes:{processingState:fixture.state,version:calls.uploads?'3':fixture.prior,expired:false},
        relationships:{preReleaseVersion:{data:{id:'train'}},app:{data:{id:spec.app}}}}],
      included:[{type:'preReleaseVersions',id:'train',attributes:{platform:'IOS',version:'1.0'}}]};
    assert.equal(pathname,'/v1/betaGroups/'+spec.group+'/builds');
    return {data:calls.posts&&fixture.visible?[{type:'builds',id:buildId}]:[]};
  });
  const options={home,spec,apple,authorize:guard(home,id,spec),recheck:()=>{},
    archive:async()=>({info,issues:[],upload:async()=>{calls.uploads++;if(fixture.timeout)throw Error('模拟上传超时');}})};
  return {home,grant,calls,fixture,run:async override=>submit({...options,...override})};
}

test('缺同任务同组授权、授权过期或候选变动时不触碰 Apple',async t=>{
  const {home,grant,calls,run}=setup(t);
  await assert.rejects(run(),/授权/);
  for(const changes of [{action:'other'},{candidate:'d'.repeat(64)},{team:'other'},{group:id},{expires:'2001-01-01'},{task:buildId}]){
    grant(changes);
    await assert.rejects(run(),/授权/);
  }
  grant();
  await assert.rejects(run({recheck:()=>{throw Error('候选变化');}}),/候选变化/);
  assert.equal(calls.reads,0);
  assert.equal(existsSync(join(home,'releases')),false);
});

test('处理时不得分配，延迟读回期间重复进入不重复写入',async t=>{
  const {fixture,calls,grant,run}=setup(t);
  grant();fixture.state='PROCESSING';
  assert.equal((await run()).state,'processing');
  assert.equal(calls.posts,0);
  fixture.state='VALID';fixture.visible=false;
  assert.equal((await run()).state,'awaiting-group-readback');
  assert.equal((await run()).state,'awaiting-group-readback');
  fixture.visible=true;
  const result=await run();
  assert.equal(result.state,'group-verified');
  assert.ok(result.uploadSucceeded&&result.groupChecked);
  assert.equal((await run()).state,'group-verified');
  assert.equal(calls.posts,1);
  assert.equal(calls.uploads,1);
});

test('其他组自动接收、组非内部、构建号冲突均拒绝归档上传',async t=>{
  const {fixture,calls,grant,run}=setup(t);
  grant();fixture.auto=true;
  await assert.rejects(run(),/自动接收/);
  fixture.auto=false;fixture.group=false;
  await assert.rejects(run(),/内部测试/);
  fixture.group=true;fixture.prior='3';
  await assert.rejects(run(),/已有同号/);
  assert.equal(calls.uploads,0);
});
test('上传结果不明确只回读，禁止重新上传或分配',async t=>{
  const {fixture,calls,grant,run}=setup(t);
  grant();fixture.timeout=true;
  await assert.rejects(run(),/超时/);
  assert.equal((await run()).state,'upload-uncertain');
  assert.equal(calls.uploads,1);
  assert.equal(calls.posts,0);
});
test('分配请求超时但 Apple 已收录，重入仅读回',async t=>{
  const {fixture,calls,grant,run}=setup(t);
  grant();fixture.postTimeout=true;
  await assert.rejects(run(),/超时/);
  assert.equal((await run()).state,'group-verified');
  assert.equal(calls.posts,1);
});
test('Apple 验证失败或候选归档后被替换不得分配',async t=>{
  const {fixture,calls,grant,run}=setup(t);
  grant();fixture.state='FAILED';
  let checks=0;
  await assert.rejects(run({recheck:()=>{if(++checks===3)throw Error('归档后被替换');}}),/归档后/);
  assert.equal(calls.uploads,0);
  assert.equal((await run()).state,'failed');
  assert.equal(calls.posts,0);
});
test('不匹配构建号、应用与图标问题一次汇总',()=>{
  assert.throws(()=>checkProduct(spec,{info:{...info,CFBundleIdentifier:'bad',CFBundleVersion:'2'},
    issues:['图标有透明通道']}),/透明.*应用标识.*构建号/);
});
test('拒绝外部翻页链接，不将授权令牌发送到其他服务',async()=>{
  let count=0;
  const api=appleClient(spec,async()=>{count++;return {data:[],links:{next:'https://invalid.example/v1/builds'}};});
  await assert.rejects(api.find(),/分页/);assert.equal(count,1);
});
