import assert from 'node:assert/strict';
import {homedir} from 'node:os';
import test from 'node:test';
import {checkBrowser,probeBrowser} from '../steer-engine-management/rd-browser.mjs';

const real={skip:process.env.STEER_RD_BROWSER_INTEGRATION==='1'?false:'需在已安装 Chrome 的节点显式运行'};
const document=content=>'<!doctype html><meta charset="utf-8"><main>需求示例</main>'+content;

test('缺少工具、沙箱启动失败和非法输入均明确拒绝，不泄露节点信息',async()=>{
  assert.match((await probeBrowser({playwright:{}})).summary,/未安装.*Playwright/);
  const launches=[];
  const playwright={chromium:{async launch(options){launches.push(options);throw Error('PRIVATE');}}};
  for (const html of ['', null, '一'.repeat(4200000)]) {
    assert.equal((await checkBrowser(html,{playwright})).ok,false);
  }
  assert.equal((await checkBrowser(document(''),{signal:AbortSignal.abort(),playwright})).ok,false);
  assert.equal(launches.length,0);
  const failed=await probeBrowser({playwright});
  assert.equal(failed.ok,false);
  assert.match(failed.summary,/沙箱/);
  assert.doesNotMatch(failed.summary,/PRIVATE/);
  assert.ok(launches.length>0);
  for(const options of launches){
    assert.equal(options.chromiumSandbox,true);
    assert.equal(options.env.HOME===homedir(),false);
    assert.equal(options.env.PATH,'/usr/bin:/bin');
    assert.equal(options.env.OPENAI_API_KEY,undefined);
    assert.ok(!options.args.some(flag=>/no-sandbox|disable-web-security|user-data-dir|remote-debugging/.test(flag)));
  }
});

test('真实探针运行桌面、窄屏、文档滚动和弹窗键盘测试',real,async()=>{
  const result=await probeBrowser();
  assert.equal(result.ok,true,result.summary);
  assert.deepEqual(result.viewports.map(view=>[view.width,view.height,view.scrolls,view.dialogs,view.triggers,view.focusReturns]),
    [[1280,800,1,1,1,1],[375,667,1,1,1,1]]);
});

test('局部滚动和无关联的原生弹窗可验收，不误报已测业务按钮',real,async()=>{
  const result=await checkBrowser(document('<div style="overflow:auto;height:180px"><p style="height:400px">内容</p></div>'+
    '<dialog><button>关闭</button></dialog><script>if(origin!=="null" || window.RTCPeerConnection || window.showOpenFilePicker)throw Error();'+
    'try{localStorage.setItem("sample","x");throw Error()}catch(e){if(e.name!=="SecurityError")throw e}</script>'));
  assert.equal(result.ok,true,result.summary);
  assert.ok(result.viewports.every(view=>view.scrolls===1 && view.dialogs===1 && !view.triggers && view.focusReturns===1));
  assert.match(result.summary,/仅检查原生行为/);
});

test('定位窄屏横向溢出和被截断的内容',real,async()=>{
  const wide=await checkBrowser(document('<div style="width:800px">内容</div>'));
  assert.equal(wide.ok,false);
  assert.match(wide.summary,/375×667.*横向溢出/);
  const clipped=await checkBrowser(document('<style>html{overflow:hidden}</style><div style="height:1200px"></div>'));
  assert.equal(clipped.ok,false);
  assert.match(clipped.summary,/不能滚动/);
});

test('Esc 被阻止或关闭后焦点离开原按钮时拒绝',real,async()=>{
  const locked=await checkBrowser(document('<dialog oncancel="event.preventDefault()"><button>关闭</button></dialog>'));
  assert.equal(locked.ok,false);
  assert.match(locked.summary,/Esc/);
  const lost=await checkBrowser(document('<button id="wrong">其他</button>'+
    '<dialog onclose="document.getElementById(\'wrong\').focus()"><button>关闭</button></dialog>'));
  assert.equal(lost.ok,false);
  assert.match(lost.summary,/焦点没有回到/);
});

test('拒绝外部资源、本地文件、弹窗和脚本报错，结果仅含固定中文原因',real,async()=>{
  for (const sample of [
    '<script>fetch("https://example.invalid/PRIVATE").catch(()=>{})</script>',
    '<img src="file:///PRIVATE-nonexistent">',
    '<script>open("about:blank#PRIVATE")</script>',
    '<script>throw Error("PRIVATE")</script>',
  ]){
    const result=await checkBrowser(document(sample));
    assert.equal(result.ok,false,result.summary);
    assert.match(result.summary,/阻止|脚本错误/);
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE|file:|http|about:/);
  }
});

test('中止正在执行的验收，浏览器关闭且不把结果判为成功',real,async()=>{
  const controller=new AbortController();
  const verifying=checkBrowser(document('<button>内容</button>'),{signal:controller.signal});
  setTimeout(()=>controller.abort(),100);
  const result=await verifying;
  assert.equal(result.ok,false);
  assert.match(result.summary,/取消/);
});

test('按按钮名称进入真实页面并打开弹窗，按钮不存在不会降级为直接显示',real,async()=>{
  const html=document('<button onclick="setTimeout(()=>document.querySelector(\'section\').hidden=false,150)">进入</button>'+
    '<section hidden><button aria-label="第一笔详情" onclick="window.openerButton=this;document.querySelector(\'dialog\').showModal()">展开</button></section>'+
    '<dialog onclose="window.openerButton.focus()"><button>关闭</button></dialog>');
  const result=await checkBrowser(html,{path:['进入','第一笔详情']});
  assert.equal(result.ok,true,result.summary);
  assert.ok(result.viewports.every(view=>view.triggers===1&&view.focusReturns===1));
  assert.equal((await checkBrowser(html,{path:['进入','不存在']})).ok,false);
});

test('多步协议仅接受受限动作和初始片段，不接受网址、脚本、快捷键或无限等待',async()=>{
  for(const steps of [[],['js:request()'],['open:https://example.invalid'],['Control+L'],['start:#x" onload="'],
    ['start:#one'],['Tab','start:#one'],['Tab','--case'],['click:'],['select:字段'],Array(97).fill('Tab')]){
    const result=await checkBrowser(document('<button>样例</button>'),{path:['--steps',...steps],playwright:{}});
    assert.equal(result.ok,false);
    assert.match(result.summary,/--help/);
  }
});

test('两个屏宽实按键盘检查页内导航、禁用跳过、表单提交与恢复，独立路径重置',real,async()=>{
  const html=document('<a href="#detail">打开</a><section hidden><form><label>查询<input></label>'+
    '<button disabled>提交</button><button type="button">返回</button></form><output></output></section>'+
    '<script>const input=document.querySelector("input"),form=input.form;'+
    'onhashchange=()=>{document.querySelector("section").hidden=false;input.focus()};'+
    'input.oninput=()=>form.querySelector("button").disabled=!input.value;'+
    'form.onsubmit=e=>{e.preventDefault();document.querySelector("output").textContent=navigator.onLine?"找到了":"未连接"};'+
    'if(location.hash==="#ready")document.querySelector("main").textContent="已初始化";</script>');
  const result=await checkBrowser(html,{path:['--steps','Tab','focus:打开','Enter','focus:查询','disabled:提交','Tab',
    'focus:返回','Shift+Tab','focus:查询','fill:查询=示例','enabled:提交','Enter','text:未连接','online','Enter',
    'text:找到了','--case','start:#ready','text:已初始化','absent:找到了']});
  assert.equal(result.ok,true,result.summary);
  assert.equal(result.viewports.length,4);
  assert.ok(result.viewports.slice(0,2).every(v=>v.tabs===3&&v.enters===3&&v.focus===4&&v.disabled===1));
  assert.match(result.summary,/模拟/);
});

test('精确定位第二条路径的窄屏问题、遮挡和键盘焦点错误，不带出页面数据',real,async()=>{
  const html=document('<style>@media(max-width:500px){aside{width:870px}}</style>'+
    '<button onclick="document.querySelector(\'aside\').hidden=false">测试</button><aside hidden>详情</aside>');
  const bad=await checkBrowser(html,{path:['--steps','Tab','focus:测试','--case','click:测试','text:详情']});
  assert.equal(bad.ok,false);
  assert.match(bad.summary,/375×667 路径 2 第 1 步.*横向溢出/);
  const covered=await checkBrowser(document('<button>测试</button><div style="position:fixed;inset:0">遮挡</div>'),
    {path:['--steps','Tab']});
  assert.equal(covered.ok,false);
  assert.match(covered.summary,/遮挡/);
  const wrong=await checkBrowser(document('<button>一</button><button>PRIVATE</button>'),{path:['--steps','Tab','focus:PRIVATE']});
  assert.equal(wrong.ok,false);
  assert.match(wrong.summary,/焦点/);
  assert.doesNotMatch(wrong.summary,/PRIVATE/);
});

test('可提交本地表单事件但不可发送网络请求，交付原型的无脚本模式检查静态首屏',real,async()=>{
  const blocked=await checkBrowser(document('<form action="https://example.invalid/PRIVATE"><button>提交</button></form>'),
    {path:['--steps','click:提交']});
  assert.equal(blocked.ok,false);
  assert.doesNotMatch(blocked.summary,/PRIVATE/);
  const empty=await checkBrowser('<!doctype html><body><main></main><script>document.querySelector("main").innerText="dynamic"</script>',
    {staticView:true});
  assert.equal(empty.ok,false);
  assert.match(empty.summary,/禁用脚本/);
  const page=await checkBrowser(document('<button>查看</button>'),{staticView:true});
  assert.equal(page.ok,true,page.summary);
  assert.match(page.summary,/首屏可见/);
});

test('提交后只有一句文本结果的页面仍可继续核对',real,async()=>{
  const html=document('<button onclick="document.body.textContent=12345">确认</button>');
  const result=await checkBrowser(html,{path:['--steps','Tab','Enter','text:12345']});
  assert.equal(result.ok,true,result.summary);
});
