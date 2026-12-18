import {existsSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';

const root='https://rd-check.invalid/';
const source='https://rd-preview.invalid/page';
const fixedTools=join(homedir(),'.agent-autoloop','steer-node','rd-tools','node_modules','playwright-core');
const sizes=[[1280,800],[375,667]];
const shell='<!doctype html><style>body{margin:0}iframe{display:block;width:100vw;height:100vh;border:0}</style>'+
  '<iframe sandbox="allow-scripts" allow="camera \'none\'; microphone \'none\'; geolocation \'none\'" src="'+source+'"></iframe>';
const headers={
  'content-type':'text/html; charset=utf-8','referrer-policy':'no-referrer','cache-control':'no-store',
  'x-dns-prefetch-control':'off','x-content-type-options':'nosniff',
  'permissions-policy':'camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=(), serial=(), '+
    'clipboard-read=(), clipboard-write=(), local-fonts=(), fullscreen=(), web-share=(), hid=(), bluetooth=()',
};
const contentPolicy="sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "+
  "img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'; connect-src 'none'";
const shellPolicy="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-src "+source;
const failure=summary=>({ok:false,summary});
const cancelled='已取消浏览器检查。';
const timeout='浏览器检查超时，请检查原型是否卡住。';
const unavailable='未能启动隔离浏览器，请核对节点的 Chrome 或 Chromium 安装和沙箱权限。';
const unsafe='已阻止原型访问外部资源、打开新窗口或跳转，请使用自包含的单页原型。';

async function launch(chromium,home,signal) {
  const candidates=[{channel:'chrome'},...['/usr/bin/chromium','/usr/bin/chromium-browser',
    '/Applications/Chromium.app/Contents/MacOS/Chromium'].filter(path=>existsSync(path)).map(executablePath=>({executablePath}))];
  for(const candidate of candidates){
    if(signal?.aborted) return;
    try{
      // 不使用现有用户目录、调试端口、代理凭据或项目内的依赖。沙箱失败不降级。
      return await chromium.launch({...candidate,headless:true,chromiumSandbox:true,timeout:4500,
        env:{HOME:home,TMPDIR:home,XDG_CONFIG_HOME:home,XDG_CACHE_HOME:home,PATH:'/usr/bin:/bin'},
        args:['--disable-extensions','--disable-sync','--disable-background-networking','--disable-component-update',
          '--disable-gpu','--disable-software-rasterizer','--no-pings','--disable-breakpad','--deny-permission-prompts',
          '--force-webrtc-ip-handling-policy=disable_non_proxied_udp','--host-resolver-rules=MAP * ~NOTFOUND',
          '--proxy-server=http://0.0.0.0:0','--proxy-bypass-list=<-loopback>','--js-flags=--max-old-space-size=96']});
    }catch{ /* 仅尝试下一种本机安装 */ }
  }
}

// 在原型脚本之前安装。诊断不采集原型文字、外部地址或任何页面定义的异常。
function isolate(){
  for(const name of ['RTCPeerConnection','webkitRTCPeerConnection','WebTransport','showOpenFilePicker',
    'showSaveFilePicker','showDirectoryPicker']){
    Object.defineProperty(window,name,{value:undefined,configurable:false,writable:false});
  }
  let blocked=false;
  // 浏览器可能先于 CSP 拦截 file:。同样记录被拒绝的资源加载，不回传路径。
  window.addEventListener('error',event=>{
    if(event.target instanceof Element && event.target.matches('img,script,link,iframe,object,embed,source,audio,video')){
      blocked=true;
    }
  },true);
  for(const name of ['open','alert','confirm','prompt','print']){
    Object.defineProperty(window,name,{value:()=>{blocked=true;return null;},configurable:false,writable:false});
  }
  window.addEventListener('securitypolicyviolation',()=>{blocked=true;},true);
  Object.defineProperty(window,'__rdBlocked',{get:()=>blocked});
}

// 检查实际尺寸及可滚动性。允许表格等局部横向滚动，整页不能超宽。
function layout(insideDialog){
  const root=insideDialog?document.querySelector('dialog:modal'):document.scrollingElement;
  if(!root || self.origin!=='null' || !document.body || !document.body.childElementCount) return -1;
  if(root.scrollWidth>root.clientWidth+1 || (insideDialog && root.getBoundingClientRect().width>innerWidth+1)) return -2;
  const nodes=root.querySelectorAll('*');
  if(nodes.length>6000) return -3;
  let scrolls=0;
  for(const node of [root,...nodes]){
    if(!node.clientHeight || node.scrollHeight<=node.clientHeight+1) continue;
    const style=getComputedStyle(node);
    const page=node===document.scrollingElement;
    if(page && (['clip','hidden'].includes(style.overflowY) ||
      (style.overflowY==='visible' && ['clip','hidden'].includes(getComputedStyle(document.body).overflowY)))) return -4;
    if(!page && !['scroll','auto'].includes(style.overflowY)){
      if(node===root || (node===document.body && ['hidden','clip'].includes(style.overflowY))) return -4;
      continue;
    }
    const original=node.scrollTop;
    node.scrollTo({top:original>0?0:node.scrollHeight,behavior:'instant'});
    if(node.scrollTop===original) return -4;
    node.scrollTo({top:original,behavior:'instant'});
    if(++scrolls===12) break;
  }
  return scrolls;
}

// 优先走明确关联的原生按钮。无关联时只验证 showModal 的原生行为，不点击任意业务按钮。
// 可选的操作路径只按无障碍名称点击隔离页中的可见按钮，不解释选择器、脚本或页面地址。
async function openByName(frame,path){
  let opener;
  for(const [n,name] of path.entries()){
    const button=frame.getByRole('button',{name,exact:true}).first();
    await button.waitFor({state:'visible',timeout:2600});
    if(n===path.length-1){
      if(await frame.evaluate(layout,false)<0)return;
      opener=await button.elementHandle();
    }
    await button.click({timeout:1800});
  }
  const dialog=frame.locator('dialog:modal');
  await dialog.waitFor({state:'visible',timeout:1000});
  return {dialog,opener};
}

async function modal(frame,page,index,openedByName) {
  const dialog=openedByName?.dialog||frame.locator('dialog').nth(index);
  const opened=openedByName?'trigger':await dialog.evaluate(node=>{
    if(node.open) return node.matches(':modal')?'open':'skip';
    const trigger=node.id && [...document.querySelectorAll('button[aria-controls],button[commandfor]')].find(button=>
      (button.getAttribute('aria-controls')===node.id || (button.getAttribute('commandfor')===node.id &&
        button.getAttribute('command')==='show-modal')) && !button.disabled && button.getClientRects().length);
    const opener=trigger || document.createElement('button');
    if(!trigger){
      opener.style.cssText='position:fixed;top:0;left:0;opacity:0';
      document.body.append(opener);
    }
    opener.focus({preventScroll:true});
    if(document.activeElement!==opener) return 'failed';
    if(trigger) trigger.click();
    else node.showModal();
    Object.defineProperty(node,'__rdFocus',{value:()=> {
      const result=document.activeElement===opener;
      if(!trigger) opener.remove();
      return result;
    },configurable:true});
    return trigger?'trigger':'native';
  });
  if(opened==='skip') return {skip:true};
  const focused=()=>dialog.evaluate(node=>node.matches(':modal') &&
    (node.contains(document.activeElement)?'inside':document.hasFocus()?'outside':'chrome'));
  if(await focused()!=='inside') return failure('原生弹窗未打开或打开后焦点不在弹窗内。');
  const scrolls=await frame.evaluate(layout,true);
  if(!Number.isInteger(scrolls) || scrolls<0 || scrolls>12) return failure('原生弹窗内容溢出或不能滚动。');
  for(const key of ['Tab','Shift+Tab']){
    await page.keyboard.press(key);
    // Chrome 可能先将焦点移到地址栏，再按一次回到网页。
    if(await focused()==='chrome') await page.keyboard.press(key);
    if(await focused()!=='inside') return failure('按 Tab 切换焦点时离开了弹窗。');
  }
  await page.keyboard.press('Escape');
  await page.waitForTimeout(50);
  if(openedByName?await dialog.count():await dialog.evaluate(node=>node.open)) return failure('按 Esc 后原生弹窗没有关闭。');
  if(opened!=='open' && !(openedByName?await openedByName.opener.evaluate(button=>document.activeElement===button):
      await dialog.evaluate(node=>node.__rdFocus()===true))) return failure('弹窗关闭后焦点没有回到打开按钮。');
  return {scrolls,trigger:opened==='trigger',focus:opened!=='open'};
}

async function inspect(browser,html,width,height,path) {
  const context=await browser.newContext({viewport:{width,height},offline:true,acceptDownloads:false,
    serviceWorkers:'block',permissions:[],bypassCSP:false,locale:'zh-CN',timezoneId:'UTC',reducedMotion:'reduce'});
  let blocked=false,broken=false;
  try{
    context.setDefaultTimeout(1500);
    await context.addInitScript(isolate);
    const allowed=new Map([[root,[shell,shellPolicy]],[source,[html,contentPolicy]]]);
    await context.route('**/*',async route=>{
      const req=route.request(),url=req.url(),entry=allowed.get(url);
      if(!entry || !req.isNavigationRequest() || req.method()!=='GET'){
        blocked=true;
        return route.abort().catch(()=>{});
      }
      allowed.delete(url);
      await route.fulfill({body:entry[0],headers:{...headers,'content-security-policy':entry[1]}}).catch(()=>{blocked=true;});
    });
    await context.routeWebSocket('**/*',ws=>{blocked=true;return ws.close().catch(()=>{});});
    const page=await context.newPage();
    context.on('page',extra=>{blocked=true;void extra.close().catch(()=>{});});
    page.on('dialog',dialog=>{blocked=true;void dialog.dismiss().catch(()=>{});});
    page.on('download',download=>{blocked=true;void download.cancel().catch(()=>{});});
    page.on('pageerror',()=>{broken=true;});
    page.on('framenavigated',frame=>{
      if(frame.url().split('#')[0] !== (frame===page.mainFrame()?root:source)) blocked=true;
    });
    await page.goto(root,{waitUntil:'load',timeout:3000});
    const frame=page.frames().find(f=>f.url().split('#')[0]===source);
    if(!frame || allowed.size) return failure('未能打开隔离原型。');
    await page.waitForTimeout(90);
    const trouble=async()=>blocked || await frame.evaluate(()=>window.__rdBlocked===true)
      ?failure(unsafe):broken?failure('原型运行时出现脚本错误。'):null;
    let issue=await trouble();
    if(issue) return issue;
    let scrolls=await frame.evaluate(layout,false);
    if(!Number.isInteger(scrolls) || scrolls>12) return failure('页面布局检查失败。');
    if(scrolls<0){
      const reasons=['页面为空或未正确隔离。','整页出现横向溢出。','页面元素过多，未执行交互检查。','内容超出屏幕且不能滚动。'];
      return failure(reasons[-scrolls-1]||'页面布局检查失败。');
    }
    let dialogs=0,triggers=0,focusReturns=0;
    const opened=path.length?await openByName(frame,path).catch(()=>null):null;
    if(path.length&&!opened)return failure('没有按按钮路径打开弹窗，请检查按钮的无障碍名称、加载状态和页面宽度。');
    const count=opened?1:await frame.locator('dialog').count();
    for(let index=0;index<Math.min(count,4);index++){
      const result=await modal(frame,page,index,opened);
      if(result.ok===false) return result;
      if(result.skip) continue;
      dialogs++;
      if(result.trigger) triggers++;
      if(result.focus) focusReturns++;
      scrolls+=result.scrolls;
    }
    issue=await trouble();
    return issue || {ok:true,width,height,scrolls,dialogs,triggers,focusReturns};
  }catch{
    return failure(blocked?unsafe:'无法完成页面或弹窗检查，请核对原型。');
  }finally{await context.close().catch(()=>{});}
}

export async function checkBrowser(html,{signal,playwright,path=[]}={}){
  if(!Array.isArray(path)||path.length>3||path.some(name=>typeof name!=='string'||!name.trim()||name.length>90))
    return failure('最多提供三个按钮的无障碍名称。');
  if(signal?.aborted) return failure(cancelled);
  if(typeof html!=='string' || !html.trim() || Buffer.byteLength(html)>1024*1024) return failure('原型不能为空或超过 1 MB。');
  // 仅允许协调器提供已加载的测试依赖，绝不从原型所在项目解析 Playwright。
  let chromium=playwright?.chromium;
  if(!playwright){
    const load=createRequire(import.meta.url);
    for(const path of ['./node_modules/playwright-core',fixedTools]){
      try{chromium=load(path).chromium;if(chromium)break;}catch{/* 仅使用插件自身或节点固定工具目录 */}
    }
  }
  if(!chromium?.launch) return failure('节点未安装可用的 Playwright Core，请先准备浏览器验收工具。');
  let home,browser,timer,abort;
  try{
    home=await mkdtemp(join(tmpdir(),'steer-rd-browser-'));
    browser=await launch(chromium,home,signal);
    if(signal?.aborted) return failure(cancelled);
    if(!browser) return failure(unavailable);
    const stop=new Promise(resolve=>{
      timer=setTimeout(()=>resolve(failure(timeout)),path.length?23000:10000);
      abort=()=>resolve(failure(cancelled));
      signal?.addEventListener('abort',abort,{once:true});
    });
    const viewports=[];
    for(const [width,height] of sizes){
      const checked=await Promise.race([inspect(browser,html,width,height,path),stop]);
      if(!checked.ok) return failure(width+'×'+height+' '+checked.summary);
      viewports.push(checked);
    }
    const total=key=>viewports.reduce((sum,view)=>sum+view[key],0);
    const dialogs=total('dialogs');
    const summary='隔离浏览器已检查 1280×800 和 375×667，整页无横向溢出。'+
      (path.length?'已沿指定按钮路径打开弹窗。':'')+
      (total('scrolls')?'可滚动区域检查通过。':'')+
      (dialogs?'原生弹窗 Tab、Esc 检查通过。'+(total('focusReturns')?'已核对焦点返回。':'')+
        (total('triggers')<dialogs?'未关联按钮的弹窗仅检查原生行为。':''):'未检测到可检查的原生弹窗。');
    return {ok:true,summary,viewports};
  }catch{return failure(signal?.aborted?cancelled:'节点未能完成隔离浏览器检查。');}
  finally{
    clearTimeout(timer);
    if(abort) signal?.removeEventListener('abort',abort);
    await browser?.close().catch(()=>{});
    if(home) await rm(home,{recursive:true,force:true}).catch(()=>{});
  }
}

export async function probeBrowser(options={}){
  const result=await checkBrowser('<!doctype html><button aria-controls="sample" onclick="document.querySelector(\'dialog\').showModal()">打开</button>'+
    '<dialog id="sample"><button>一</button><button>二</button></dialog><div style="height:1600px"></div>',options);
  if(!result.ok) return result;
  if(!result.viewports.every(view=>view.scrolls>0 && view.triggers===1 && view.focusReturns===1)){
    return failure('浏览器未完成弹窗与滚动自检。');
  }
  return {...result,summary:'Chrome 或 Chromium 已通过隔离启动、布局、滚动、Tab、Esc 和焦点返回自检。'};
}
