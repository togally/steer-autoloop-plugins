import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,win32} from 'node:path';

// Windows 浏览器子进程仍需要系统安装与运行时目录。不要传 USERPROFILE，仿造 Windows 登录配置会导致浏览器提前退出。
// 不继承真实配置、账号、令牌、代理或 Worker 的 PATH。
export function browserEnvironment(home,systemEnv=process.env,platform=process.platform){
  if(platform!=='win32')return {HOME:home,TMPDIR:home,XDG_CONFIG_HOME:home,XDG_CACHE_HOME:home,PATH:'/usr/bin:/bin'};
  const root=systemEnv.SystemRoot||'C:\\Windows';
  const drive=win32.parse(root).root.slice(0,2);
  const system=win32.join(root,'System32');
  const env={SystemRoot:root,WINDIR:root,SystemDrive:drive,PATH:system+';'+root,ComSpec:win32.join(system,'cmd.exe'),
    HOME:home,APPDATA:win32.join(home,'Roaming'),LOCALAPPDATA:win32.join(home,'Local'),
    TMP:win32.join(home,'Temp'),TEMP:win32.join(home,'Temp')};
  return env;
}

// 只返回固定分类，不把 Playwright 日志中的机器路径、启动参数或页面内容写入任务。
function diagnose(error){
  const text=String(error?.message??'');
  if(error?.code==='ENOENT'||/distribution .*not found|executable doesn't exist|executable not found/i.test(text))
    return {reason:'未安装'};
  if(error?.code==='EPERM'||error?.code==='EACCES'||/sandboxing failed|no usable sandbox|permission denied|access is denied|operation not permitted/i.test(text))
    return {reason:'沙箱或执行权限不足'};
  if(error?.name==='TimeoutError'||/timeout .*exceeded|timed out/i.test(text))return {reason:'启动超时',retry:true};
  if(/ENOSPC|no space left/i.test(text)||error?.code==='ENOSPC')return {reason:'空间不足'};
  const exit=text.match(/exitCode=(-?\d{1,10})\b/)?.[1];
  if(exit)return {reason:'启动退出码 '+exit,retry:true};
  return {reason:'启动异常',retry:true};
}

export async function releaseBrowser({browser,home}={}){
  await browser?.close().catch(()=>{});
  if(home)await rm(home,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
}

const skip=summary=>({status:'skip',summary});
const channels=new Map([['chrome','Chrome'],['msedge','Edge'],[undefined,'Chromium']]);

// 同一次启动最多尝试三个受限通道，再给可恢复故障一次全新临时目录的冷启动机会。
export async function launchBrowser(signal,verify,loadDriver=()=>import('playwright-core')){
  let chromium;
  try{({chromium}=await loadDriver());}
  catch{return skip('浏览器驱动加载失败，请修复 Worker 安装后继续。');}
  const end=performance.now()+13000;
  const attempts=[...channels],errors=new Map();
  let retry;
  for(let index=0;index<attempts.length||retry;index++){
    signal.throwIfAborted();
    const again=index===attempts.length;
    const candidate=again?retry:attempts[index];
    if(again)retry=undefined;
    const [channel,label]=candidate;
    const remaining=Math.floor(end-performance.now());
    if(remaining<500)break;
    let browser,home,env;
    try{
      home=await mkdtemp(join(tmpdir(),'steer-lab-browser-'));
      env=browserEnvironment(home);
      if(process.platform==='win32'){
        for(const dir of [env.APPDATA,env.LOCALAPPDATA,env.TEMP])await mkdir(dir);
      }
    }catch{
      await releaseBrowser({home});
      return skip('浏览器临时目录不可用，请检查节点磁盘空间与写入权限后继续。');
    }
    try{
      signal.throwIfAborted();
      browser=await chromium.launch({channel,chromiumSandbox:true,headless:true,timeout:Math.min(remaining,5500),env,
        args:['--disable-extensions','--disable-sync','--disable-background-networking','--disable-component-update',
          '--disable-gpu','--no-pings','--disable-breakpad','--deny-permission-prompts','--disable-quic',
          '--force-webrtc-ip-handling-policy=disable_non_proxied_udp','--host-resolver-rules=MAP * ~NOTFOUND',
          '--proxy-server=http://0.0.0.0:0','--proxy-bypass-list=<-loopback>','--js-flags=--max-old-space-size=96']});
      signal.throwIfAborted();
      await verify(browser);
      signal.throwIfAborted();
      return {browser,home,label};
    }catch(error){
      await releaseBrowser({browser,home});
      signal.throwIfAborted();
      const problem=diagnose(error);
      errors.set(label,label+' '+(browser?'隔离页未通过':problem.reason)+(again?' 已重试':''));
      if(!again&&!retry&&problem.retry)retry=candidate;
    }
  }
  return skip('浏览器未就绪。'+[...errors.values()].join('，')+'。请检查节点环境后继续。');
}
