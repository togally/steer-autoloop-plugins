import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {manifest} from '../steer-engine-management/lab/files.mjs';
import {browserEnvironment,launchBrowser,releaseBrowser} from '../steer-engine-management/lab/browser-launch.mjs';
import {checkBrowser,probeBrowser} from '../steer-engine-management/lab/browser-check.mjs';

function sample(t,html){
  const cwd=realpathSync.native(mkdtempSync(join(tmpdir(),'lab-screen-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  writeFileSync(join(cwd,'index.html'),html);
  writeFileSync(join(cwd,'app.js'),"localStorage.setItem('test','test')");
  return {cwd,files:manifest(cwd)};
}

test('无页面、取消或送审后文件被修改均不启动浏览器',async t=>{
  assert.equal((await checkBrowser({files:[]})).status,'skip');
  const s=sample(t,'<p>ok</p>');
  assert.equal((await checkBrowser({...s,signal:AbortSignal.abort()})).status,'skip');
  writeFileSync(join(s.cwd,'index.html'),'changed');
  assert.equal((await checkBrowser(s)).status,'fix');
});

const mask='<button>操作</button><div role="dialog" hidden style="position:fixed;inset:0">弹窗</div>';
for(const [title,html,expected] of [
  ['正常隐藏弹窗及同源脚本',mask+'<script src="app.js"></script>',/窄屏与桌面首屏检查通过/],
  ['窄屏误显示的 hidden 弹窗',mask+'<style>@media(max-width:500px){[hidden]{display:flex}}</style>',/窄屏.*遮罩/],
  ['桌面横向溢出','<style>@media(min-width:900px){div{width:1500px}}</style><div>内容</div>',/桌面.*横向溢出/],
  ['外部脚本被隔离且未透露地址','<script src="https://example.invalid/UNTRUSTED"></script>',/未允许的资源/],
  ['脚本异常不透传原文','<script>throw Error("UNTRUSTED")</script>',/脚本错误/]
]){
  test(title,{timeout:25000},async t=>{
    const report=await checkBrowser(sample(t,html));
    if(report.status==='skip')return t.skip(report.summary);
    assert.equal(report.status,title.startsWith('正常')?'pass':'fix',report.summary);
    assert.match(report.summary,expected);
    assert.doesNotMatch(report.summary,/UNTRUSTED/);
  });
}

test('安装和接单自检在真实隔离页面完成点击、存储和刷新', {timeout:20000},async t=>{
  assert.deepEqual(await probeBrowser({signal:AbortSignal.abort()}),{status:'skip',summary:'已取消浏览器检查。'});
  const result=await probeBrowser();
  if(result.status==='skip'&&process.platform!=='win32')return t.skip(result.summary);
  assert.equal(result.status,'pass',result.summary);
  assert.match(result.summary,/刷新保存检查通过/);
});

test('Windows 只保留系统路径，并分开浏览器的用户数据、缓存及临时目录',()=>{
  const env=browserEnvironment('C:\\probe',{SystemRoot:'C:\\Windows',ProgramFiles:'C:\\Program Files',
    HOME:'private',TEMP:'private',LOCALAPPDATA:'private',USERPROFILE:'private',HTTPS_PROXY:'private',API_KEY:'private'},'win32');
  assert.equal(env.ProgramFiles,undefined);
  assert.equal(env.SystemDrive,'C:');
  assert.equal(Object.hasOwn(env,'USERPROFILE'),false);
  assert.equal(env.HOME,'C:\\probe');
  assert.equal(new Set([env.HOME,env.APPDATA,env.LOCALAPPDATA,env.TEMP]).size,4);
  assert.doesNotMatch(JSON.stringify(env),/private/);
});

test('备用通道和有界冷启动全程使用沙箱，失败只返回安全分类',async()=>{
  const homes=new Set();
  const signal=new AbortController().signal;
  const result=await launchBrowser(signal,()=>{},async()=>({chromium:{async launch(options){
    assert.equal(options.chromiumSandbox,true);
    homes.add(options.env.HOME);
    throw Error('UNTRUSTED --private exitCode=23');
  }}}));
  assert.equal(homes.size,4);
  for(const home of homes)assert.ok(!existsSync(home));
  assert.equal(result.status,'skip');
  assert.match(result.summary,/启动退出码 23 已重试/);
  assert.doesNotMatch(result.summary,/UNTRUSTED|private/);
  assert.equal((await launchBrowser(signal,()=>{},async()=>{throw Error('UNTRUSTED');})).summary,
    '浏览器驱动加载失败，请修复 Worker 安装后继续。');
});

test('启动后隔离页不工作时关闭浏览器，切换到能完成实测的受限通道',async()=>{
  const closed=[];
  const result=await launchBrowser(new AbortController().signal,browser=>{
    if(browser.channel==='chrome')throw Error('probe failed');
  },async()=>({chromium:{async launch({channel}){return {channel,async close(){closed.push(channel);}};}}}));
  try{
    assert.equal(result.label,'Edge');
    assert.deepEqual(closed,['chrome']);
  }finally{await releaseBrowser(result);}
  assert.deepEqual(closed,['chrome','msedge']);
});
