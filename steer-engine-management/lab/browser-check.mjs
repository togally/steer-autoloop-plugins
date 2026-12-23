import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,win32} from 'node:path';
import {preview} from './files.mjs';
import {previewPolicy} from './preview.mjs';
import {operate,validateCases} from './scenarios.mjs';

const root='https://lab-check.invalid/';
const skip=summary=>({status:'skip',summary});
const fix=summary=>({status:'fix',summary});
const mime={html:'text/html',css:'text/css',js:'text/javascript',mjs:'text/javascript',json:'application/json'};
const virtual=name=>root+name.split('/').map(encodeURIComponent).join('/');

// 白名单构造子进程环境，不继承个人配置、代理、密钥或登录目录。
function environment(home){
  if(process.platform!=='win32')return {HOME:home,TMPDIR:home,XDG_CONFIG_HOME:home,XDG_CACHE_HOME:home,PATH:'/usr/bin:/bin'};
  const system=process.env.SystemRoot||'C:\\Windows';
  return {SystemRoot:system,WINDIR:system,PATH:win32.join(system,'System32')+';'+system,
    HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,TMP:home,TEMP:home};
}

async function launch(home,signal){
  const {chromium}=await import('playwright-core');
  for(const channel of ['chrome','msedge',undefined]){
    signal.throwIfAborted();
    try{
      return await chromium.launch({channel,chromiumSandbox:true,headless:true,timeout:4000,env:environment(home),
        args:['--disable-extensions','--disable-sync','--disable-background-networking','--disable-component-update',
          '--disable-gpu','--no-pings','--disable-breakpad','--deny-permission-prompts','--disable-quic',
          '--force-webrtc-ip-handling-policy=disable_non_proxied_udp','--host-resolver-rules=MAP * ~NOTFOUND',
          '--proxy-server=http://0.0.0.0:0','--proxy-bypass-list=<-loopback>','--js-flags=--max-old-space-size=96']});
    }catch{ /* 只尝试下一种受沙箱保护的浏览器 */ }
  }
}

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
  let broken=false,blocked=false,opened=false;
  const screen=width<600?'窄屏':'桌面';
  const label=screen+(scenario?'场景 '+(index+1)+' ':'');
  try{
    context.setDefaultTimeout(3000);
    await context.addInitScript(isolate);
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
    const page=await context.newPage();
    context.on('page',extra=>{blocked=true;void extra.close().catch(()=>{});});
    page.on('dialog',d=>{blocked=true;void d.dismiss().catch(()=>{});});
    page.on('download',d=>{blocked=true;void d.cancel().catch(()=>{});});
    page.on('pageerror',()=>{broken=true;});
    page.on('crash',()=>{broken=true;});
    await page.goto(url,{waitUntil:'load',timeout:4000});
    const verify=async stage=>{
      const result=await page.evaluate(layout);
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
        await operate(page,step,async()=>{
          // 仅此一步可再次请求同一入口，页面自行跳转仍会被拒绝。
          opened=false;
          await page.reload({waitUntil:'load',timeout:4000});
        });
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
  }finally{await context.close().catch(()=>{});}
}

export async function checkBrowser({cwd,files,signal,cases,entryName}){
  if(cases!==undefined){
    try{validateCases(cases);}catch{return fix('业务场景无效，未运行脚本。');}
  }
  const entry=entryName?files.find(f=>f.preview&&f.name===entryName&&f.name.endsWith('.html')):
    files.find(f=>f.preview&&f.name==='index.html')??files.find(f=>f.preview&&f.name.endsWith('.html'));
  if(!entry)return skip('无可预览的 HTML，未执行浏览器检查。');
  const deadline=AbortSignal.timeout(cases?90000:20000);
  const stop=signal?AbortSignal.any([signal,deadline]):deadline;
  const interrupted=()=>signal?.aborted?skip('已取消浏览器检查。'):fix('浏览器检查超时，请排查页面和操作耗时。');
  if(stop.aborted)return interrupted();
  let browser,onStop;
  const cancelled=new Promise(resolve=>{
    onStop=()=>{resolve(interrupted());void browser?.close().catch(()=>{});};
    stop.addEventListener('abort',onStop,{once:true});
  });
  async function run(){
    let home;
    try{
      const assets=new Map();
      for(const f of files){
        const type=f.name.split('.').pop();
        if(f.preview&&Object.hasOwn(mime,type)&&(type!=='html'||f===entry))
          assets.set(virtual(f.name),{body:preview(cwd,files,f.name),type});
      }
      home=await mkdtemp(join(tmpdir(),'steer-lab-browser-'));
      browser=await launch(home,stop).catch(()=>null);
      if(stop.aborted)return interrupted();
      if(!browser)return skip('未找到可在系统沙箱内启动的 Chrome、Edge 或 Chromium，未执行浏览器检查。');
      const runs=[],issues=[];
      for(const [w,h] of [[375,812],[1280,800]]){
        for(const [index,scenario] of (cases??[null]).entries()){
          stop.throwIfAborted();
          const issue=await inspect(browser,assets,virtual(entry.name),w,h,scenario,index);
          if(scenario)runs.push({index,width:w,steps:scenario.steps.length,status:issue?'fix':'pass',
            ...(issue?.step?{failedStep:issue.step}:{})});
          if(!issue)continue;
          issues.push(issue.summary);
          // 每个场景使用全新浏览器上下文。收集独立断言错误，环境或隔离故障则立即停止。
          if(!issue.step||issue.fatal)return {...fix(issues.join('\n')),runs};
        }
      }
      if(issues.length)return {...fix(issues.join('\n')),runs};
      if(cases)return {status:'pass',runs,summary:'窄屏与桌面各实测 '+cases.length+' 个业务场景，操作和预期均通过。'};
      return {status:'pass',summary:'窄屏与桌面首屏检查通过，未验证具体业务操作。'};
    }catch{
      return stop.aborted?interrupted():fix('交付文件校验或浏览器加载失败，请核对后重新实测。');
    }finally{
      await browser?.close().catch(()=>{});
      if(home)await rm(home,{recursive:true,force:true,maxRetries:2}).catch(()=>{});
    }
  }
  try{return await Promise.race([run(),cancelled]);}
  finally{stop.removeEventListener('abort',onStop);}
}
