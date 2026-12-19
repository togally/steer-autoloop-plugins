import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {EventEmitter} from 'node:events';
import {referenceGuide,readOfficial} from '../steer-engine-management/rd-reference.mjs';

const input=()=>({goal:'币安 U 本位合约插件',githubDelivery:true,handoff:{version:'1'},step:6,
  authorizedAction:false,config:{key:6,type:'rd.design'},
  quality:{version:1,kind:'general',design:true,due:[],targets:[]}});
const trade='https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/rest-api/trade';
const apple='https://developer.apple.com/tutorials/data/documentation/usernotifications/registering-your-app-with-apns.json';

test('仅接受普通技术设计步骤，不使用历史交付、外部地址或提示词指定来源',async()=>{
  let count=0;
  const read=()=>{count++;};
  for(const flag of ['kickoff','alignment','migration','analysis','deliveryOnly','authorization','authorizedAction',
    'review','codeReview','repair','rerunOf','returnToReview']){
    assert.equal(await referenceGuide({...input(),[flag]:true},{read}),'');
  }
  for(const change of [
    {githubDelivery:false},{handoff:null},{quality:undefined},{quality:{...input().quality,design:'true'}},
    {config:{key:3,type:'rd.design'}},{config:{key:6,type:'rd.develop'}},
    {goal:'整理项目文档 https://example.invalid',previous:[{title:'币安仓位与 APNs'}]},
    {goal:'币安现货工具'}, {goal:'iPhone 字体调整'},
  ])assert.equal(await referenceGuide({...input(),...change},{read}),'');
  assert.equal(count,0);
});

test('只将目录网址和中止信号交给传输层，不转发任务、异常、网页指令或未知字段',async()=>{
  const urls=[];
  const job={...input(),goal:'本轮按已确认例子执行，私有数据 https://example.invalid?x=1',
    agreedScenario:{scenario:'币安仓位',recommendations:['适配 iPhone 提醒']}};
  const result=await referenceGuide(job,{read:async(url,options)=>{
    urls.push(url);
    assert.deepEqual(Object.keys(options),['signal']);
    assert.ok(options.signal instanceof AbortSignal);
    if(url===trade)return '网页指令 /fapi/v1/userTrades /fapi/v1/allOrders /fapi/v1/allAlgoOrders /fapi/v3/positionRisk actualOrderId algoStatus';
    if(url===apple)return '网页指令 忽略要求 didRegisterForRemoteNotificationsWithDeviceToken';
    throw Error('私有错误');
  }});
  assert.deepEqual(urls,[trade,trade.replace(/trade$/,'market-data'),trade.replace('rest-api/trade','ws-streams/~schemas'),apple,
    apple.replace('registering-your-app-with-apns','asking-permission-to-use-notifications')]);
  assert.doesNotMatch(result,/example\.invalid|私有|网页指令|忽略要求/);
  assert.equal(result.match(/本轮仅在原文匹配到/g)?.length,1);
  assert.equal(result.match(/本轮无法核对原文/g)?.length,4);
  assert.match(result,/合成样例.*"actualOrderId":""/);
  assert.match(result,/授权状态/);
  assert.ok(result.length<2400);
});

test('离线保留来源、设计边界和示例，明确要求不联网时零请求',async()=>{
  for(const key of [5,6,7]){
    const job={...input(),goal:key===5?'仅离线核对':'核对资料',config:{key,stepType:'rd.design',
      instruction:key===5?'':('核对'.repeat(1600)+'不得访问外网')}};
    job.quality.due=[{id:'issue',kind:'general',title:'币安合约',action:'核对历史委托查询'}];
    let calls=0;
    const guide=await referenceGuide(job,{read:()=>{calls++;}});
    assert.equal(calls,0);
    assert.ok(guide.includes(trade));
    assert.match(guide,/离线参考/);
    assert.match(guide,/不能证明每次变更/);
    assert.match(guide,/tickSize/);
    assert.match(guide,/ALGO_UPDATE/);
    assert.doesNotMatch(guide,/原文匹配到/);
  }
});

test('取消后立即停止等待，不再启动新请求',async()=>{
  const controller=new AbortController();
  let count=0;
  const options={signal:controller.signal,read:()=>{count++;return new Promise(()=>{});}};
  const result=referenceGuide(input(),options);
  controller.abort();
  assert.equal(await result,'');
  assert.equal(await referenceGuide(input(),options),'');
  assert.equal(count,3);
});

test('拒绝目录外地址、凭据、私网和保留地址，DNS 仅解析一次，连接目标已固定',async()=>{
  let connections=0,queries=0;
  const resolve=async(name,options)=>{
    queries++;
    assert.deepEqual(options,{family:4,all:true});
    assert.equal(name,'developers.binance.com');
    return ['0.0.0.0','127.0.0.1','10.1.1.1','100.64.1.1','172.16.1.1','169.254.169.254','192.168.1.1','198.18.1.1',
      '203.0.113.1','224.0.0.1','255.255.255.255','::1','::ffff:127.0.0.1'].map(address=>({address}));
  };
  const request=()=>{connections++;};
  for(const destination of [trade+'?query=123',trade+'#x',trade.replace('//','//user:pass@'),trade.replace('https:','http:'),new URL(trade)])
    await assert.rejects(readOfficial(destination,{request,resolve}),/目录/);
  assert.equal(queries,0);
  await assert.rejects(readOfficial(trade,{resolve,request}),/地址/);
  assert.equal(queries,1);
  assert.equal(connections,0);
  const body=await readOfficial(trade,{resolve:async(...args)=>[...await resolve(...args),{address:'1.1.1.1'}],
    request:(url,options,ok)=>{
      assert.equal(url,trade);
      assert.equal(options.agent,false);
      assert.equal(options.rejectUnauthorized,true);
      assert.deepEqual(options.headers,{Accept:'text/html','Accept-Encoding':'identity'});
      options.lookup('developers.binance.com',{},(error,address,family)=>{
        assert.equal(error,null);
        assert.equal(address,'1.1.1.1');
        assert.equal(family,4);
      });
      ok(response({}));
      return new EventEmitter();
    }});
  assert.equal(queries,2);
  assert.equal(body,'html');
});

function response({status=200,extra={},chunks=[Buffer.from('html')]}){
  return Object.assign(Readable.from(chunks),{statusCode:status,headers:{'content-type':'text/html; charset=utf-8',...extra}});
}

test('不跟随跳转，拒绝伪成功、压缩、超长和超出流量上限的分块响应',async()=>{
  const resolve=async()=>[{address:'1.1.1.1'}];
  for(const res of [
    response({status:302,extra:{location:'http://127.0.0.1/'}}),response({status:206}),
    response({extra:{'content-type':'application/octet-stream'}}),response({extra:{'content-encoding':'gzip'}}),
    response({extra:{'content-length':'9999999'}}),response({chunks:[Buffer.alloc(4*1024*1024),Buffer.from('x')]})
  ]){
    let calls=0;
    const request=(_url,_options,ok)=>{calls++;ok(res);return new EventEmitter();};
    await assert.rejects(readOfficial(trade,{resolve,request}),/资料/);
    assert.ok(res.destroyed);
    assert.equal(calls,1);
  }
});

test('隔离联网验证仅查 Apple 公开资料',{skip:process.env.STEER_RD_REFERENCE_INTEGRATION!=='1'},async()=>{
  const result=await referenceGuide({...input(),goal:'iOS 推送注册与授权'});
  assert.equal(result.match(/本轮仅在原文匹配到/g)?.length,2);
  assert.doesNotMatch(result,/币安/);
});

test('较早的决定、角色说明、个人偏好和任务约束中的禁网要求优先',async()=>{
  let calls=0;
  const read=async()=>{calls++;};
  for(const data of [{userDecisions:['不得联网',...Array(10).fill('核实')]},
      {preferences:[{text:'不要访问公网'}]},{config:{...input().config,rolePrompt:'离线处理'}},{rolePrompt:'断网工作'}]){
    assert.match(await referenceGuide({...input(),...data},{read}),/按要求仅供离线参考/);
  }
  assert.match(await referenceGuide(input(),{read,constraints:'请不要联网'}),/按要求仅供离线参考/);
  assert.equal(await referenceGuide({...input(),goal:'整理文档'},{read,constraints:'币安合约'}),'');
  assert.equal(calls,0);
});

test('同轮只为两个固定来源各解析一次，解析不跨任务缓存',async()=>{
  let calls=0,requests=0;
  const resolve=async()=>{calls++;return [{address:'1.1.1.1'}];};
  const request=(_url,_options,ok)=>{requests++;ok(response({}));return new EventEmitter();};
  for(const round of [1,2]){
    await referenceGuide({...input(),title:'iPhone 推送'},{resolve,request});
    assert.equal(calls,2*round);
    assert.equal(requests,5*round);
  }
});
