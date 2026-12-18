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
  for (const html of ['', null, '一'.repeat(350000)]) {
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
