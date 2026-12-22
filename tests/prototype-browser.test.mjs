import test from 'node:test';
import assert from 'node:assert/strict';
import {checkBrowser} from '../steer-engine-management/rd-browser.mjs';

const integration={skip:process.env.STEER_RD_BROWSER_INTEGRATION!=='1'};
const page='<style>a:not(:focus){position:absolute;width:1px;height:1px;overflow:hidden}'+
  'aside{position:fixed;inset:0;background:white}</style><a href="#main">跳至正文</a>'+
  '<main tabindex="-1" id="main"><h1>标题</h1><button>预览</button></main>';
const run=(html,...steps)=>checkBrowser(html,{path:['--steps',...steps]});
test('双宽真实键盘跳转和抽屉退场',integration,async()=>{
  const result=await run(page+'<aside hidden></aside><script>document.querySelector("button").onclick=()=>{const a=document.querySelector("aside");a.hidden=false;setTimeout(()=>a.hidden=true,280)}</script>',
    'text:标题','Tab','focus:跳至正文','Enter','text:标题','click:预览','text:标题');
  assert.ok(result.ok,result.summary);
});
test('持续遮挡、同名按钮和跳转失败均拒绝',integration,async()=>{
  assert.match((await run(page+'<aside></aside>','text:标题')).summary,/遮挡/);
  assert.match((await run(page+'<button>预览</button>','click:预览')).summary,/唯一/);
  assert.match((await run(page.replace('href=', 'onclick="return false" href='),'text:标题')).summary,/目标/);
});
