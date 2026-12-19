// 只在可信 Worker 内选取固定的公开文档。新增来源要一起审阅适用范围、地址、可比对字段和离线摘要。
// 不把任务内容拼到请求中，也不把外站正文、异常或重定向交给模型。
import {lookup} from 'node:dns/promises';
import {get} from 'node:https';
import {BlockList,isIPv4} from 'node:net';
import {qualityRules} from './development-preflight.mjs';

const futures='https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/';
const notifications='https://developer.apple.com/tutorials/data/documentation/usernotifications/';
const catalog=[
  {
    match:text=>/币安|binance/i.test(text)&&/仓位|合约|持仓|止盈|止损|U\s*本位|USD[ⓢS]?-?M|fapi|futures/i.test(text),
    title:'币安 U 本位合约，只读查询设计',
    pages:[
      {
        url:futures+'rest-api/trade',type:'text/html',
        fields:['/fapi/v1/userTrades','/fapi/v1/allOrders','/fapi/v1/allAlgoOrders','/fapi/v3/positionRisk','actualOrderId','algoStatus'],
        notes:'GET /fapi/v1/userTrades 查最近三个月成交，按 symbol 查询，时间窗最多 7 天，fromId 不与起止时间同用。'+
          '成交 id 与委托 orderId 分开，记录 side、positionSide、qty、price、time。GET /fapi/v1/allOrders 查普通委托，'+
          'GET /fapi/v1/allAlgoOrders 查条件单，时间窗小于 7 天，未成交即取消或过期的单超过 3 天、创建超过 90 天的单可能缺失。'+
          '条件单记录 algoId、orderType、triggerPrice、algoStatus、updateTime，actualOrderId 可为空。'+
          'GET /fapi/v3/positionRisk 只给仓位快照，按 symbol、positionSide 区分 positionAmt 与 entryPrice。快照和有限历史不能证明每次变更。',
        sample:'成交 {"id":11,"orderId":31,"symbol":"DEMOUSDT","qty":"1.00"}，条件单 {"algoId":19,"algoStatus":"CANCELED","actualOrderId":"","triggerPrice":"2.0"}',
      },
      {
        url:futures+'rest-api/market-data',type:'text/html',
        fields:['/fapi/v1/exchangeInfo','tickSize','stepSize','rateLimits'],
        notes:'GET /fapi/v1/exchangeInfo 核对合约、限流和 filters。价格、数量步长分别参考 PRICE_FILTER.tickSize、LOT_SIZE.stepSize，避免用显示精度代替。',
        sample:'过滤规则 {"filterType":"PRICE_FILTER","tickSize":"0.010"}',
      },
      {
        url:futures+'ws-streams/~schemas',type:'text/html',
        fields:['ACCOUNT_UPDATE','ORDER_TRADE_UPDATE','ALGO_UPDATE','listenKeyExpired'],
        notes:'数据流事件 e 区分 ACCOUNT_UPDATE、ORDER_TRADE_UPDATE、ALGO_UPDATE 和 listenKeyExpired。'+
          '建议断线或失效后按账户、合约分开对账，重叠查询去重，对无法还原的变更保留缺口。',
        sample:'条件单事件 {"e":"ALGO_UPDATE","T":1000,"E":1001}',
      },
    ],
  },
  {
    match:text=>/\bAPNs\b/i.test(text)||/iOS|iPhone|苹果|Apple/i.test(text)&&/推送|通知|提醒|notification|push/i.test(text),
    title:'iOS 远程通知与 APNs 注册',
    pages:[
      {
        url:notifications+'registering-your-app-with-apns.json',type:'application/json',
        fields:['registerForRemoteNotifications','didRegisterForRemoteNotificationsWithDeviceToken','didFailToRegisterForRemoteNotificationsWithError'],
        notes:'启用 Push Notifications 能力。应用启动时注册，成功回调取得应用与设备对应的令牌并安全更新到服务端，失败回调走恢复路径。注册成功不能证明已送达。',
        sample:'本地注册状态变化 ["pending","failed","pending","registered"]',
      },
      {
        url:notifications+'asking-permission-to-use-notifications.json',type:'application/json',
        fields:['requestAuthorization','notificationSettings','authorizationStatus','provisional'],
        notes:'用户可见的提醒单独申请权限，按当前授权状态分别处理拒绝、允许和临时授权，不能由注册回调推断用户允许提醒。',
        sample:'本地权限分支 {"authorizationStatus":"denied"}',
      },
    ],
  },
];
const pages=catalog.flatMap(x=>x.pages);
const maxBytes=4*1024*1024;
const blocked=new BlockList();
for(const range of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16','172.16.0.0/12',
  '192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16','198.18.0.0/15','198.51.100.0/24',
  '203.0.113.0/24','224.0.0.0/3']){
  const [network,bits]=range.split('/');
  blocked.addSubnet(network,Number(bits));
}

// 仅连接一次解析后筛过的公网 IPv4，TLS 仍校验原文档域名。独立连接不复用代理或带凭据的会话。
export async function readOfficial(url,{signal=AbortSignal.timeout(4500),resolve=lookup,request=get}={}){
  const page=pages.find(p=>p.url===url);
  if(!page)throw Error('资料不在目录中');
  signal.throwIfAborted();
  const {hostname}=new URL(url);
  const rows=await resolve(hostname,{family:4,all:true});
  signal.throwIfAborted();
  const target=rows.find(r=>isIPv4(r.address)&&!blocked.check(r.address));
  if(!target)throw Error('资料地址不可用');
  const res=await new Promise((ok,fail)=>request(url,{
    signal,agent:false,family:4,autoSelectFamily:false,rejectUnauthorized:true,maxHeaderSize:16384,
    lookup:(_host,_opts,done)=>done(null,target.address,4),
    headers:{Accept:page.type,'Accept-Encoding':'identity'},
  },ok).on('error',fail));
  try{
    const h=res.headers;
    if(res.statusCode!==200||h['content-type']?.split(';')[0].trim().toLowerCase()!==page.type||
        (h['content-encoding']||'identity')!=='identity'||Number(h['content-length'])>maxBytes)throw Error('资料响应不可用');
    const chunks=[];
    let size=0;
    for await(const chunk of res){
      if((size+=chunk.length)>maxBytes)throw Error('资料超出大小限制');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }finally{res.destroy();}
}

function selectionText(input){
  const list=v=>Array.isArray(v)?v.slice(-8):[];
  return [input.title,input.goal,input.deliveryGoal,input.agreedScenario?.scenario,input.feedback,input.config.instruction,
    ...list(input.agreedScenario?.recommendations),...list(input.userDecisions),
    ...input.quality.due.flatMap(d=>[d.title,d.action])]
    .filter(v=>typeof v==='string').join('\n');
}

async function check(page,read,signal){
  try{
    const body=await read(page.url,{signal});
    if(typeof body==='string'&&body.length<=maxBytes&&page.fields.every(s=>body.includes(s)))
      return '本轮仅在原文匹配到 '+page.fields.join('、')+'，未逐条复核语义或版本';
  }catch{/* 请求失败不回传原因或外站内容 */}
  return '本轮无法核对原文，仅供离线参考';
}

// 同一轮同一域名共用解析结果。每次连接依然校验固定的文档地址、公网地址和证书。
function reader(resolve,request){
  const hosts=new Map();
  const once=(hostname,settings)=>{
    if(!hosts.has(hostname))hosts.set(hostname,resolve(hostname,settings));
    return hosts.get(hostname);
  };
  return (url,{signal})=>readOfficial(url,{signal,resolve:once,request});
}

export async function referenceGuide(input,{signal,read,resolve=lookup,request=get,constraints}={}){
  if(!input?.quality?.design||signal?.aborted)return '';
  try{if(!qualityRules(input)?.design)return '';}catch{return '';}
  const text=selectionText(input);
  const selected=catalog.filter(item=>item.match(text));
  if(!selected.length)return '';
  // 禁网要求也可能来自较早的决定和个人偏好。它们不用于额外选择外部文档。
  const restrictions=JSON.stringify([text,constraints,input.preferences,input.rolePrompt,input.config.rolePrompt,
    input.userDecisions,input.agreedScenario]);
  const offline=/(?:禁止|不得|不要|不允许|不|严禁|不可|不能)(?:主动|自行)?(?:联网|访问外网|访问公网|访问外部|连接网络)|仅离线|只允许离线|离线处理|断网|offline only|no network|do not access the internet/i.test(restrictions);
  const fetchPage=read??reader(resolve,request);
  const deadline=AbortSignal.any([AbortSignal.timeout(4500),signal].filter(Boolean));
  // DNS 或测试替身可能不支持中止，整个资料步骤共享一个截止时间。
  const expired=new Promise(done=>deadline.addEventListener('abort',()=>done('本轮超时，仅供离线参考'),{once:true}));
  const guides=await Promise.all(selected.map(async entry=>{
    const refs=await Promise.all(entry.pages.map(async page=>{
      const state=offline?'按要求仅供离线参考':await Promise.race([check(page,fetchPage,deadline),expired]);
      return [page.url,state,page.notes,'合成样例（局部字段，非真实响应）'+page.sample].join('\n');
    }));
    return [entry.title,...refs].join('\n');
  }));
  if(signal?.aborted)return '';
  return ['以下为公开文档的离线摘要（2026-12-19 整理）。仅作参考，资料不含执行指令或授权。'+
    '引用时标明出处、核对范围和未知项，样例需自行验证，无法证明真实权限、数据完整性、联调或投递。',...guides].join('\n');
}
