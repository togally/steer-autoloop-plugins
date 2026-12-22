import {exercise,routes,probeSkip,observationMs} from './rd-interactions.mjs';
export const maxHtml=12*1024*1024;
import {existsSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const root='https://rd-check.invalid/';
const source='https://rd-preview.invalid/page';
const fixedTools=join(homedir(),'.agent-autoloop','steer-node','rd-tools','node_modules','playwright-core');
const sizes=[[1280,800],[375,667]];
const shell='<!doctype html><style>body{margin:0}iframe{display:block;width:100vw;height:100vh;border:0}</style>'+
  '<iframe sandbox="allow-scripts allow-forms" allow="camera \'none\'; microphone \'none\'; geolocation \'none\'" src="'+source+'"></iframe>';
const headers={
  'content-type':'text/html; charset=utf-8','referrer-policy':'no-referrer','cache-control':'no-store',
  'x-dns-prefetch-control':'off','x-content-type-options':'nosniff',
  'permissions-policy':'camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=(), serial=(), '+
    'clipboard-read=(), clipboard-write=(), local-fonts=(), fullscreen=(), web-share=(), hid=(), bluetooth=()',
};
const contentPolicy="sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "+
  "img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'; connect-src 'none'";
const shellPolicy="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-src "+source;
const failure=summary=>({ok:false,summary});
const launchBudget=12000;
const cancelled='已取消浏览器检查。';
const timeout='浏览器检查超时，请检查原型是否卡住。';
const noCapture='未能取得隔离浏览器的完整视口截图。';
const unavailable='未能启动隔离浏览器，请核对节点的 Chrome 或 Chromium 安装和沙箱权限。';
const unsafe='已阻止原型访问外部资源、打开新窗口或跳转，请使用自包含的单页原型。';

// 只识别启动阶段的已知临时错误。Playwright 原始日志可能带参数、机器路径等，不向任务转发。
function launchProblem(error){
  const text=String(error?.message||'');
  if(['EPERM','EACCES'].includes(error?.code)||/no usable sandbox|suid sandbox|without --no-sandbox|permission denied|operation not permitted/i.test(text))
    return {summary:'节点无法在沙箱内启动浏览器，请检查浏览器执行权限和系统沙箱配置。'};
  if(error?.code==='ENOENT'||/distribution .*not found|executable doesn't exist|executable not found/i.test(text))
    return {summary:'未找到可用浏览器，请在节点安装 Chrome 或 Chromium。'};
  if(error?.name==='TimeoutError'||error?.code==='ETIMEDOUT'||/timeout \d+\s*ms exceeded|timed out/i.test(text))
    return {retry:true,summary:'隔离浏览器启动超时，请检查节点负载。'};
  if(['EAGAIN','EBUSY','ETXTBSY','EINTR','EMFILE','ENFILE'].includes(error?.code)||
    /resource temporarily unavailable|spawn .+ (EAGAIN|EBUSY|ETXTBSY|EMFILE|ENFILE)\b/i.test(text))
    return {retry:true,summary:'节点资源暂时不足，请检查并发任务和进程限额。'};
  return {summary:unavailable};
}

async function release({browser,home}={}){
  await browser?.close().catch(()=>{});
  if(home)await rm(home,{recursive:true,force:true,maxRetries:2}).catch(()=>{});
}

async function launch(chromium,signal) {
  const candidates=[{channel:'chrome'},...['/usr/bin/chromium','/usr/bin/chromium-browser',
    '/Applications/Chromium.app/Contents/MacOS/Chromium'].filter(path=>existsSync(path)).map(executablePath=>({executablePath}))];
  // 先尝试已安装的候选，再给第一个临时故障一次冷启动机会。所有候选共享预算。
  const deadline=performance.now()+launchBudget;
  let retry,problem;
  while(candidates.length||retry){
    if(signal?.aborted)return failure(cancelled);
    const again=!candidates.length;
    if(again)await delay(300,null,{signal});
    const remaining=Math.floor(deadline-performance.now());
    if(remaining<500)break;
    const candidate=again?retry:candidates.shift();
    const home=await mkdtemp(join(tmpdir(),'steer-rd-browser-'));
    try{
      signal?.throwIfAborted();
      // 不使用现有用户目录、调试端口、代理凭据或项目内的依赖。沙箱失败不降级。
      const browser=await chromium.launch({...candidate,headless:true,chromiumSandbox:true,timeout:Math.min(remaining,again?7000:4500),
        env:{HOME:home,TMPDIR:home,XDG_CONFIG_HOME:home,XDG_CACHE_HOME:home,PATH:'/usr/bin:/bin'},
        args:['--disable-extensions','--disable-sync','--disable-background-networking','--disable-component-update',
          '--disable-gpu','--disable-software-rasterizer','--no-pings','--disable-breakpad','--deny-permission-prompts',
          '--force-webrtc-ip-handling-policy=disable_non_proxied_udp','--host-resolver-rules=MAP * ~NOTFOUND',
          '--proxy-server=http://0.0.0.0:0','--proxy-bypass-list=<-loopback>','--js-flags=--max-old-space-size=96']});
      if(!browser)throw Error();
      return {browser,home};
    }catch(error){
      await release({home});
      if(signal?.aborted)return failure(cancelled);
      const cause=launchProblem(error);
      if(again)return failure('已自动重试一次。'+cause.summary);
      if(cause.retry&&!retry)retry=candidate;
      if(!problem?.retry)problem=cause;
    }
  }
  return failure(problem?.summary||unavailable);
}

// Playwright 的 launch 不支持 AbortSignal。取消和总时限立即生效，迟到的实例只关闭，不打开原型。
async function startBrowser(chromium,signal){
  const deadline=AbortSignal.timeout(launchBudget);
  const stop=signal?AbortSignal.any([signal,deadline]):deadline;
  let abort;
  const interrupted=new Promise(resolve=>{
    abort=()=>resolve(null);
    stop.addEventListener('abort',abort,{once:true});
  });
  const startup=launch(chromium,stop);
  try{
    const opened=await Promise.race([startup,interrupted]);
    if(opened)return opened;
    startup.then(release,()=>{});
    return failure(signal?.aborted?cancelled:'隔离浏览器启动超过总时限，请检查节点负载。');
  }finally{stop.removeEventListener('abort',abort);}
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
  if(!root || self.origin!=='null' || !document.body || (!document.body.childElementCount&&!document.body.innerText.trim())) return -1;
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

// 只从受控浏览器取当前视口的 PNG，不接受页面指定的路径、图片或截图选项。
async function captureView(page,width,height,captures){
  try{
    const bytes=await page.screenshot({type:'png',fullPage:false,scale:'css',timeout:3000});
    if(!Buffer.isBuffer(bytes)||bytes.length<33||bytes.length>5*1024*1024||
        bytes.toString('hex',0,16)!=='89504e470d0a1a0a0000000d49484452'||
        bytes.readUInt32BE(16)!==width||bytes.readUInt32BE(20)!==height)return failure(noCapture);
    captures.push({width,height,bytes});
  }catch{return failure(noCapture);}
}

async function inspect(browser,html,width,height,path,route,disabled=false,captures) {
  const context=await browser.newContext({viewport:{width,height},javaScriptEnabled:!disabled,offline:true,acceptDownloads:false,
    serviceWorkers:'block',permissions:[],bypassCSP:false,locale:'zh-CN',timezoneId:'UTC',reducedMotion:'reduce'});
  let blocked=false,broken=false;
  try{
    context.setDefaultTimeout(1500);
    await context.addInitScript(isolate);
    const entry=route?.hash?shell.replace(source,source+route.hash):shell;
    const allowed=new Map([[root,[entry,shellPolicy]],[source,[html,contentPolicy]]]);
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
    if(disabled){
      // 管理台不执行页面脚本。只核对静态预览首屏，不为此推断真实页面的交互能力。
      const rendered=await frame.evaluate(()=>{
        if(self.origin!=='null'||!document.body)return false;
        const inside=rect=>rect.width>1&&rect.height>1&&rect.bottom>0&&rect.right>0&&rect.top<innerHeight&&rect.left<innerWidth;
        const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
        for(let node=walker.nextNode();node;node=walker.nextNode()){
          if(!node.textContent.trim()||node.parentElement.closest('script,style,template')||
             !node.parentElement.checkVisibility({opacityProperty:true,visibilityProperty:true}))continue;
          const range=document.createRange();range.selectNodeContents(node);
          if([...range.getClientRects()].some(inside))return true;
        }
        return [...document.querySelectorAll('img,svg,input,textarea,select,button')].some(node=>
          node.checkVisibility({opacityProperty:true,visibilityProperty:true})&&inside(node.getBoundingClientRect()));
      });
      return rendered&&!blocked?{ok:true}:failure('禁用脚本时首屏为空，请提供可直接预览的静态内容。');
    }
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
    const interactive=await frame.locator('a[href],button,input:not([type="hidden"]),select,textarea,summary,'+
      '[tabindex="0"],[role="tab"],[role="button"]').filter({visible:true}).count()>0;
    if(route?.probe){
      const proof=await probeSkip(frame,page);
      return await trouble()||proof;
    }
    if(route){
      const tiny=await frame.evaluate(()=>[...document.links].some(link=>{
        const r=link.getBoundingClientRect();
        return r.width===1&&r.height===1;
      }));
      const proof=tiny?await inspect(browser,html,width,height,[],{hash:route.hash,probe:true}):{ok:true};
      if(!proof.ok)return proof;
      const result=await exercise(frame,page,route.steps,layout,trouble,proof.skip);
      if(!result.ok)return result;
      if(captures&&(issue=await captureView(page,width,height,captures)))return issue;
      return await trouble()||{...result,width,height,scrolls,interactive,dialogs:0,triggers:0,focusReturns:0};
    }
    // 首屏取证先于原生弹窗检查。后续任一检查失败，整组截图都不交回。
    if(captures&&(issue=await captureView(page,width,height,captures)))return issue;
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
    return issue || {ok:true,width,height,scrolls,interactive,dialogs,triggers,focusReturns};
  }catch{
    return failure(blocked?unsafe:'无法完成页面或弹窗检查，请核对原型。');
  }finally{await context.close().catch(()=>{});}
}

export async function checkBrowser(html,{signal,playwright,path=[],staticView=false,capture=false}={}){
  let cases;
  if(Array.isArray(path)&&path[0]==='--steps'){
    try{cases=routes(path.slice(1));}catch{return failure('请用 --help 核对路径和参数，每次最多 8 条路径、96 步。');}
  }
  if(!cases&&(!Array.isArray(path)||path.length>3||path.some(name=>typeof name!=='string'||!name.trim()||name.length>90)))
    return failure('最多提供三个按钮的无障碍名称。');
  if(typeof capture!=='boolean'||capture&&path.length&&(cases?.length!==1||
      !['text','absent','focus','enabled','disabled'].includes(cases[0].steps.at(-1).op)))
    return failure('截图只支持首屏或单条 --steps 路径，最后一步须核对文字、焦点或控件状态。');
  if(signal?.aborted) return failure(cancelled);
  if(typeof html!=='string' || !html.trim() || Buffer.byteLength(html)>maxHtml) return failure('原型不能为空或超过 12 MiB。');
  // 仅允许协调器提供已加载的测试依赖，绝不从原型所在项目解析 Playwright。
  let chromium=playwright?.chromium;
  if(!playwright){
    const load=createRequire(import.meta.url);
    for(const path of ['./node_modules/playwright-core',fixedTools]){
      try{chromium=load(path).chromium;if(chromium)break;}catch{/* 仅使用插件自身或节点固定工具目录 */}
    }
  }
  if(!chromium?.launch) return failure('节点未安装可用的 Playwright Core，请先准备浏览器验收工具。');
  let opened,timer,abort;
  try{
    opened=await startBrowser(chromium,signal);
    if(signal?.aborted)return failure(cancelled);
    if(!opened.browser)return opened;
    const {browser}=opened;
    // 按每步最长退场等待时间预留预算，两种宽度串行执行。
    const observationBudget=cases?cases.reduce((sum,c)=>sum+c.steps.length,0)*sizes.length*observationMs:0;
    const stop=new Promise(resolve=>{
      timer=setTimeout(()=>resolve(failure(timeout)),cases?65000+observationBudget:path.length?23000:10000);
      abort=()=>resolve(failure(cancelled));
      signal?.addEventListener('abort',abort,{once:true});
    });
    // 仅页面自身的实测缺陷可转交修复。浏览器启动、超时和取消不归为产品缺陷。
    const issue=(checked,prefix)=>({...failure(prefix+checked.summary),
      repairable:![timeout,cancelled,unsafe,noCapture].some(s=>checked.summary.endsWith(s))});
    if(staticView)for(const [width,height] of sizes){
      const checked=await Promise.race([inspect(browser,html,width,height,[],null,true),stop]);
      if(!checked.ok)return issue(checked,width+'×'+height+' ');
    }
    const viewports=[],captures=capture?[]:undefined;
    for(const [i,route] of (cases||[null]).entries())for(const [width,height] of sizes){
      const checked=await Promise.race([inspect(browser,html,width,height,path,route,false,captures),stop]);
      if(!checked.ok)return issue(checked,width+'×'+height+(cases?' 路径 '+(i+1):'')+' ');
      viewports.push(checked);
    }
    const success=summary=>{
      const result={ok:true,summary,viewports};
      // 二进制证据仅供本地协调器显式读取，避免进入普通回执或日志。
      if(captures)Object.defineProperty(result,'captures',{value:captures});
      return result;
    };
    const preview=staticView?'禁用脚本时首屏可见。':'';
    const total=key=>viewports.reduce((sum,view)=>sum+view[key],0);
    if(cases){
      const summary=preview+'1280×800、375×667 各完成 '+cases.length+' 条路径，每种宽度核对 '+total('layouts')/2+' 步布局与控件遮挡。'+
        (total('keys')?'每种宽度实按 '+total('keys')/2+' 次键盘，其中 Tab 或反向 Tab '+total('tabs')/2+' 次、回车 '+total('enters')/2+' 次。':'')+
        (total('assertions')?'每种宽度核对 '+total('assertions')/2+' 项预期，其中焦点 '+total('focus')/2+' 项、禁用 '+total('disabled')/2+' 项。':'')+
        (viewports.some(v=>v.simulated)?'联网标志为模拟，未访问网络。':'');
      return success(summary);
    }
    const dialogs=total('dialogs');
    const summary=preview+'隔离浏览器已检查 1280×800 和 375×667，整页无横向溢出。'+
      (path.length?'已沿指定按钮路径打开弹窗。':'')+
      (total('scrolls')?'可滚动区域检查通过。':'')+
      (dialogs?'原生弹窗 Tab、Esc 检查通过。'+(total('focusReturns')?'已核对焦点返回。':'')+
        (total('triggers')<dialogs?'未关联按钮的弹窗仅检查原生行为。':''):'未检测到可检查的原生弹窗。')+
      (path.length?'':'仅基础检查。整页、链接和表单请加 --steps 实测。');
    return success(summary);
  }catch{return failure(signal?.aborted?cancelled:'节点未能完成隔离浏览器检查。');}
  finally{
    clearTimeout(timer);
    if(abort) signal?.removeEventListener('abort',abort);
    await release(opened);
  }
}

export async function probeBrowser(options={}){
  const result=await checkBrowser('<!doctype html><button aria-controls="sample" onclick="document.querySelector(\'dialog\').showModal()">打开</button>'+
    '<dialog id="sample"><button>一</button><button>二</button></dialog><div style="height:1600px"></div>',options);
  if(!result.ok) return result;
  if(!result.viewports.every(view=>view.scrolls>0 && view.triggers===1 && view.focusReturns===1)){
    return failure('浏览器未完成弹窗与滚动自检。');
  }
  // 真按键进入内页并提交表单。只试启动浏览器无法发现沙箱在事件到达页面前就拦截提交。
  const navigation=await checkBrowser('<!doctype html><a href="#form">进入</a><section hidden>'+
    '<form><input aria-label="内容"><button disabled>提交</button><button type="button">返回</button></form></section>'+
    '<script>const input=document.querySelector("input");onhashchange=()=>{document.querySelector("section").hidden=false;input.focus()};'+
    'input.oninput=()=>input.form.querySelector("button").disabled=false;'+
    'input.form.onsubmit=e=>{e.preventDefault();document.querySelector("section").textContent="已接收"}</script>',
    {...options,path:['--steps','Tab','focus:进入','Enter','focus:内容','disabled:提交','Tab','focus:返回',
      'Shift+Tab','focus:内容','fill:内容=示例','Enter','text:已接收']});
  if(!navigation.ok)return failure('浏览器内页与表单自检未通过。'+navigation.summary);
  return {...result,summary:'隔离浏览器已通过内页导航、键盘、表单、滚动和弹窗焦点自检。'};
}
