import {launchBrowser,releaseBrowser} from './browser-launch.mjs';
import {preview} from './files.mjs';
import {previewPolicy} from './preview.mjs';
import {operate,validateCases} from './scenarios.mjs';

const root='https://lab-check.invalid/';
const skip=summary=>({status:'skip',summary});
const fix=summary=>({status:'fix',summary});
const mime={html:'text/html',css:'text/css',js:'text/javascript',mjs:'text/javascript',json:'application/json'};
const virtual=name=>root+name.split('/').map(encodeURIComponent).join('/');

// 在交付脚本之前关闭能绕开 HTTP 请求拦截的通道，只保留是否被阻止的标记。
function isolate(){
  for(const name of ['RTCPeerConnection','webkitRTCPeerConnection','WebTransport',
    'showOpenFilePicker','showSaveFilePicker','showDirectoryPicker'])
    Object.defineProperty(window,name,{value:undefined,writable:false,configurable:false});
  let blocked=false;
  for(const name of ['open','alert','confirm','prompt','print'])
    Object.defineProperty(window,name,{value:()=>{blocked=true;return null;},writable:false,configurable:false});
  window.addEventListener('securitypolicyviolation',()=>{blocked=true;},true);
  Object.defineProperty(window,'__labBlocked',{get:()=>blocked});
}

// 仅在该场景的隔离文档内模拟存储异常。无需清空磁盘、修改浏览器权限或改动交付代码。
function injectStorageFault(mode){
  if(location.protocol!=='https:')return;
  let hit=false;
  Object.defineProperty(window,'__labStorageFault',{get:()=>hit,configurable:false});
  const fail=()=>{
    hit=true;
    throw new DOMException('Storage unavailable',mode==='quota'?'QuotaExceededError':'SecurityError');
  };
  if(mode==='denied'){
    Object.defineProperty(window,'localStorage',{get:fail,configurable:false});
    return;
  }
  const reading=mode==='read',writing=mode==='write';
  // 同时覆盖 Storage 标准方法和 localStorage[key] 访问；不影响 sessionStorage。
  const store=new Proxy(window.localStorage,{
    get(target,key){
      if(key==='getItem'||key==='key')return reading?fail:target[key].bind(target);
      if(key==='setItem')return reading?target.setItem.bind(target):fail;
      if(key==='clear'||key==='removeItem')return writing?fail:target[key].bind(target);
      if(reading&&typeof key==='string')return fail();
      return Reflect.get(target,key);
    },
    has:reading?fail:Reflect.has,
    ownKeys:reading?fail:Reflect.ownKeys,
    set:reading?(target,key,value)=>Reflect.set(target,key,value):fail,
    defineProperty:reading?Reflect.defineProperty:fail,
    deleteProperty:writing?fail:Reflect.deleteProperty
  });
  Object.defineProperty(window,'localStorage',{value:store,configurable:false});
}

// 仅检查实际命中鼠标/触摸的区域。避免将普通隐藏节点、折叠区或未被遮挡的页面误报。
function layout(){
  if(window.__labBlocked)return 'blocked';
  for(const x of [.1,.3,.5,.7,.9])for(const y of [.1,.3,.5,.7,.9]){
    const hit=document.elementFromPoint(innerWidth*x,innerHeight*y);
    const hidden=hit?.closest('[hidden]:not([hidden="until-found"])');
    if(!hidden)continue;
    const box=hidden.getBoundingClientRect();
    const dialog=hidden.matches('dialog,[aria-modal=true],[role=dialog],[role=alertdialog]')||
      hidden.querySelector('dialog,[aria-modal=true],[role=dialog],[role=alertdialog]');
    if(dialog||box.width>=innerWidth*.75&&box.height>=innerHeight*.65)return 'mask';
  }
  return document.documentElement.scrollWidth>innerWidth+2?'overflow':'ok';
}

async function inspect(browser,assets,url,width,height,scenario,index){
  const context=await browser.newContext({viewport:{width,height},offline:true,acceptDownloads:false,
    storageState:{cookies:[],origins:[{origin:new URL(url).origin,
      localStorage:Object.entries(scenario?.seed??{}).map(([name,value])=>({name,value}))}]},
    serviceWorkers:'block',permissions:[],bypassCSP:false,locale:'zh-CN',reducedMotion:'reduce'});
  let broken=false,blocked=false,opened=false,faultSeen=false;
  const screen=width<600?'窄屏':'桌面';
  const label=screen+(scenario?'场景 '+(index+1)+' ':'');
  try{
    context.setDefaultTimeout(3000);
    await context.addInitScript(isolate);
    if(scenario?.storageFault)await context.addInitScript(injectStorageFault,scenario.storageFault);
    await context.route('**/*',async route=>{
      const req=route.request(),u=new URL(req.url());
      const asset=assets.get(u.origin+u.pathname);
      const navigation=req.isNavigationRequest();
      if(req.method()!=='GET'||!asset||u.username||u.password||
          (navigation&&(opened||req.url()!==url))||(!navigation&&asset.type==='html')){
        blocked=true;
        return route.abort().catch(()=>{});
      }
      if(navigation)opened=true;
      await route.fulfill({body:asset.body,headers:{'content-security-policy':previewPolicy,
        'content-type':mime[asset.type]+'; charset=utf-8','cache-control':'no-store','x-dns-prefetch-control':'off',
        'x-content-type-options':'nosniff','referrer-policy':'no-referrer',
        'permissions-policy':'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()'}})
        .catch(()=>{blocked=true;});
    });
    await context.routeWebSocket('**/*',ws=>{blocked=true;return ws.close().catch(()=>{});});
    const blockExtra=extra=>{blocked=true;void extra.close().catch(()=>{});};
    let page;
    const navigation={waitUntil:'load',timeout:4000};
    const navigate=async op=>{
      if(op==='reload'){
        opened=false;
        await page.reload(navigation);
        return;
      }
      // 旧页完全关闭后才允许创建新页；资源拦截和故障注入仍属于同一个场景。
      if(page)await page.close();
      context.off('page',blockExtra);
      page=await context.newPage();
      context.on('page',blockExtra);
      page.on('dialog',d=>{blocked=true;void d.dismiss().catch(()=>{});});
      page.on('download',d=>{blocked=true;void d.cancel().catch(()=>{});});
      page.on('pageerror',()=>{broken=true;});
      page.on('crash',()=>{broken=true;});
      opened=false;
      await page.goto(url,navigation);
    };
    await navigate('initial');
    const verify=async stage=>{
      const result=await page.evaluate(layout);
      if(scenario?.storageFault)faultSeen||=await page.evaluate(()=>window.__labStorageFault===true);
      if(!opened||blocked||result==='blocked')return {...fix(label+stage+'预览存在未允许的资源、弹窗或跳转，请检查本地文件。'),fatal:true};
      if(broken)return fix(label+stage+'存在未处理的脚本错误，请修复后重测。');
      if(result==='mask')return fix(label+stage+'被标为 hidden 的弹窗或遮罩挡住，请检查隐藏样式并重测。');
      if(result==='overflow')return fix(label+stage+'出现页面横向溢出，请检查布局宽度。');
      if(result!=='ok')return fix(label+stage+'布局核验失败。');
    };
    await page.waitForTimeout(180);
    const first=await verify('首屏');
    if(first||!scenario)return first;
    for(const [i,step] of scenario.steps.entries()){
      const stage='第 '+(i+1)+' 步 '+step.op+' ';
      try{
        await operate(page,step,navigate);
        await page.waitForTimeout(75);
        const issue=await verify(stage);
        if(issue)return {...issue,step:i+1,fatal:issue.fatal||blocked||broken};
      }catch{
        // 只记录动作位置与失败类型，避免回传页面内容、错误原文或用户输入。
        const reason=blocked?'存在未允许的资源或跳转':broken?'存在未处理的脚本错误':
          ['text','value','visible','hidden','saved'].includes(step.op)?'页面或保存结果与预期不符':'控件未就绪或操作未生效';
        return {...fix(label+stage+reason+'，请对照本轮场景核对。'),step:i+1,fatal:blocked||broken};
      }
    }
    if(scenario.storageFault&&!faultSeen)return {...fix(label+'未触发约定的存储异常，请核对场景步骤。'),step:scenario.steps.length};
  }finally{await context.close().catch(()=>{});}
}

// 在与业务实测相同的离线上下文中，验证脚本、交互、存储和刷新。只使用内存中的固定样例。
async function verifyBrowser(browser){
  const body='<button id="save">保存</button><script>document.querySelector("#save").onclick=()=>localStorage.setItem("probe","ok")</script>';
  const issue=await inspect(browser,new Map([[root,{body,type:'html'}]]),root,375,812,{steps:[
    {op:'click',target:'#save'},{op:'reload'},{op:'saved',target:'probe',value:'ok'}
  ]},0);
  if(issue)throw Error('隔离页未通过');
}

// 启动超时或取消时，迟到的实例由 launchBrowser 关闭，不再执行项目脚本。
export async function probeBrowser({signal}={}){
  const deadline=AbortSignal.timeout(15000);
  const stop=signal?AbortSignal.any([signal,deadline]):deadline;
  const interrupted=()=>skip(signal?.aborted?'已取消浏览器检查。':'隔离浏览器自检超时，请检查节点负载后继续。');
  if(stop.aborted)return interrupted();
  let onStop;
  const cancelled=new Promise(resolve=>{
    onStop=()=>resolve(interrupted());
    stop.addEventListener('abort',onStop,{once:true});
  });
  const test=async()=>{
    const opened=await launchBrowser(stop,verifyBrowser);
    if(!opened.browser)return opened;
    await releaseBrowser(opened);
    return {status:'pass',summary:opened.label+' 隔离页面、交互和刷新保存检查通过。'};
  };
  try{return await Promise.race([test(),cancelled]);}
  catch{return stop.aborted?interrupted():skip('浏览器自检失败，请检查节点环境后继续。');}
  finally{stop.removeEventListener('abort',onStop);}
}

export async function checkBrowser({cwd,files,signal,cases,entryName}){
  if(cases!==undefined){
    try{validateCases(cases);}catch{return fix('业务场景无效，未运行脚本。');}
  }
  const entry=entryName?files.find(f=>f.preview&&f.name===entryName&&f.name.endsWith('.html')):
    files.find(f=>f.preview&&f.name==='index.html')??files.find(f=>f.preview&&f.name.endsWith('.html'));
  if(!entry)return skip('无可预览的 HTML，未执行浏览器检查。');
  const deadline=AbortSignal.timeout(cases?90000+Math.max(0,cases.length-4)*10000:20000);
  const stop=signal?AbortSignal.any([signal,deadline]):deadline;
  const interrupted=()=>signal?.aborted?skip('已取消浏览器检查。'):fix('浏览器检查超时，请排查页面和操作耗时。');
  if(stop.aborted)return interrupted();
  let browser,onStop;
  const cancelled=new Promise(resolve=>{
    onStop=()=>{resolve(interrupted());void browser?.close().catch(()=>{});};
    stop.addEventListener('abort',onStop,{once:true});
  });
  async function run(){
    let opened;
    try{
      const assets=new Map();
      for(const f of files){
        const type=f.name.split('.').pop();
        if(f.preview&&Object.hasOwn(mime,type)&&(type!=='html'||f===entry))
          assets.set(virtual(f.name),{body:preview(cwd,files,f.name),type});
      }
      opened=await launchBrowser(stop,verifyBrowser);
      browser=opened.browser;
      if(stop.aborted)return interrupted();
      if(!browser)return opened;
      const runs=[],issues=[];
      for(const [w,h] of [[375,812],[1280,800]]){
        for(const [index,scenario] of (cases??[null]).entries()){
          stop.throwIfAborted();
          const issue=await inspect(browser,assets,virtual(entry.name),w,h,scenario,index);
          if(scenario)runs.push({index,width:w,steps:scenario.steps.length,status:issue?'fix':'pass',
            ...(issue?.step?{failedStep:issue.step}:{}),
            ...(!issue&&scenario.storageFault?{storageFault:scenario.storageFault}:{}),
            ...(!issue&&scenario.steps.some(step=>step.op==='reopen')?{reopened:true}:{})});
          if(!issue)continue;
          issues.push(issue.summary);
          // 每个场景使用全新浏览器上下文。收集独立断言错误，环境或隔离故障则立即停止。
          if(!issue.step||issue.fatal)return {...fix(issues.join('\n')),runs};
        }
      }
      if(issues.length)return {...fix(issues.join('\n')),runs};
      if(cases){
        const reopened=runs.some(run=>run.reopened)?'已在同一浏览器会话中关页重开。':'';
        const faults=runs.some(run=>run.storageFault)?'已触发模拟的本地存储异常。':'';
        return {status:'pass',runs,summary:'窄屏与桌面各实测 '+cases.length+' 个业务场景，操作和预期均通过。'+reopened+faults};
      }
      return {status:'pass',summary:'窄屏与桌面首屏检查通过，未验证具体业务操作。'};
    }catch{
      return stop.aborted?interrupted():fix('交付文件校验或浏览器加载失败，请核对后重新实测。');
    }finally{
      await releaseBrowser(opened);
    }
  }
  try{return await Promise.race([run(),cancelled]);}
  finally{stop.removeEventListener('abort',onStop);}
}
