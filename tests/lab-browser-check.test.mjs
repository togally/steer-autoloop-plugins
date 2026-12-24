import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {manifest} from '../steer-engine-management/lab/files.mjs';
import {browserEnvironment,launchBrowser,releaseBrowser} from '../steer-engine-management/lab/browser-launch.mjs';
import {reviseCases,validateCases} from '../steer-engine-management/lab/scenarios.mjs';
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

const click=target=>({op:'click',target});
const shown=value=>({op:'text',target:'#message',value});
const reopen={op:'reopen'};

test('旧四例可增补六例，超限、错误类型、带地址的重开和无法读回的断言都拒绝',()=>{
  const create=i=>({name:'场景'+i,steps:[click('#button'),shown('好')]});
  const current=Array.from({length:4},(_,i)=>create(i));
  const more=Array.from({length:6},(_,i)=>create(i+4));
  const t={inputSeq:2,suite:{input:1,cases:current},messages:[{role:'user',text:'验证保留数据'}]};
  const all=reviseCases(t,'LAB '+JSON.stringify({cases:more})).cases;
  assert.deepEqual(all,[...current,...more]);
  assert.throws(()=>validateCases([...all,create(10),create(11),create(12)]));
  for(const bad of [{storageFault:'script'},{storageFault:{mode:'quota'}},
    {steps:[{op:'reopen',url:'https://example.invalid'},shown('好')]},
    {steps:[click('#button'),shown('好'),reopen]},
    {storageFault:'read',steps:[click('#button'),{op:'saved',target:'record',value:'ok'}]},
    {storageFault:'quota',steps:[click('#button'),{op:'saved',target:'record',value:'ok'}]}]){
    assert.throws(()=>validateCases([{...create(1),...bad}]));
  }
});

const storagePage=`<!doctype html><meta charset="utf-8">
<button id="save">保存</button><button id="read">读回</button><div id="message"></div>
<script>
const statusBox=document.querySelector('#message');
const run=fn=>{try{statusBox.textContent=fn()}catch(e){statusBox.textContent=e.name}};
document.querySelector('#save').onclick=()=>run(()=>{
  localStorage.setItem('record','fresh');
  sessionStorage.tab='same';
  return 'written';
});
document.querySelector('#read').onclick=()=>run(()=>{
  const result=JSON.parse(localStorage.getItem('old')||'[]');
  return result.length+' items';
});
run(()=>[localStorage.record||'empty',sessionStorage.tab||'new'].join('-'));
</script>`;

test('双宽度实测刷新、关闭重开、异常旧数据与存储读写故障，场景间无串用', {timeout:140000},async t=>{
  const cases=[
    {name:'新标签能读回持久数据且没有旧标签的会话状态',steps:[
      click('#save'),shown('written'),{op:'reload'},shown('fresh-same'),reopen,shown('fresh-new')
    ]},
    {name:'坏数据',seed:{old:'{'},steps:[click('#read'),shown('SyntaxError')]},
    {name:'读受阻',storageFault:'read',steps:[click('#read'),shown('SecurityError')]},
    {name:'禁止访问',storageFault:'denied',steps:[reopen,shown('SecurityError')]},
    ...['write','quota'].map(storageFault=>({name:storageFault,storageFault,seed:{record:'old'},steps:[
      click('#save'),shown(storageFault==='quota'?'QuotaExceededError':'SecurityError'),
      {op:'saved',target:'record',value:'old'},reopen,shown('old-new')
    ]})),
    {name:'独立空白场景',steps:[reopen,shown('empty-new')]}
  ];
  const report=await checkBrowser({...sample(t,storagePage),cases});
  if(report.status==='skip'&&process.platform!=='win32')return t.skip(report.summary);
  assert.equal(report.status,'pass',report.summary);
  assert.match(report.summary,/同一浏览器会话中关页重开.*模拟的本地存储异常/);
  for(const width of [375,1280]){
    const runs=report.runs.filter(run=>run.width===width);
    assert.equal(runs.length,cases.length);
    assert.equal(runs[0].reopened,true);
    assert.deepEqual(runs.flatMap(r=>r.storageFault?[r.storageFault]:[]),['read','denied','write','quota']);
  }
});

test('不曾触发故障时拒绝通过，重开后仍封锁外跳', {timeout:95000},async t=>{
  const html='<button id="go" onclick="window.open(\'https://blocked.invalid/UNTRUSTED\')">外跳</button><p id="message">ok</p>';
  const cases=[
    {name:'未实际写入',storageFault:'quota',steps:[reopen,shown('ok')]},
    {name:'重开后仍隔离',steps:[reopen,click('#go'),shown('ok')]}
  ];
  const report=await checkBrowser({...sample(t,html),cases});
  if(report.status==='skip'&&process.platform!=='win32')return t.skip(report.summary);
  assert.equal(report.status,'fix',report.summary);
  assert.match(report.summary,/未触发约定的存储异常/);
  assert.match(report.summary,/未允许的资源、弹窗或跳转/);
  assert.doesNotMatch(report.summary,/UNTRUSTED/);
});
