import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {manifest} from '../steer-engine-management/lab/files.mjs';
import {checkBrowser} from '../steer-engine-management/lab/browser-check.mjs';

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
