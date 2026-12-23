import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {manifest} from '../steer-engine-management/lab/files.mjs';
import {checkBrowser} from '../steer-engine-management/lab/browser-check.mjs';
import {reviseCases,validateCases} from '../steer-engine-management/lab/scenarios.mjs';

export const samplePage=`<!doctype html><meta charset=utf-8>
<form id="form"><input id="title"><button id="save">入库</button></form><div id="list"></div>
<script>
const show=()=>document.querySelector('#list').textContent=localStorage.books||'空';
show();document.querySelector('#form').onsubmit=e=>{
  e.preventDefault();
  localStorage.books=(localStorage.books||'')+document.querySelector('#title').value;
  show();
}
</script>`;
const steps=[{op:'fill',target:'#title',value:'天文图鉴'},
  {op:'click',target:'#save'},{op:'saved',target:'books',value:'天文图鉴'},{op:'reload'},
  {op:'text',target:'#list',value:'天文图鉴'}];
export const cases=[{name:'新装',steps:[{op:'text',target:'#list',value:'空'},...steps]},
  {name:'升级',seed:{books:'旧书'},steps:[...steps,{op:'text',target:'#list',value:'旧书'}]}];
function fixture(t,html){
  const cwd=realpathSync.native(mkdtempSync(join(tmpdir(),'lab-use-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  writeFileSync(join(cwd,'index.html'),html);
  return {cwd,files:manifest(cwd),cases};
}

test('限制场景语言和替换范围，不运行脚本、任意选择器或无交互的空断言',()=>{
  for(const bad of [[],[{op:'reload'}],steps.slice(0,1),[{op:'click',target:'body'},steps.at(-1)],
    [...steps,{op:'eval',value:'x'}],[...steps,{op:'text',target:'#list',value:''}],
    [...steps,{op:'press',target:'#title',value:'Control+U'}],[...steps,{...steps.at(-1),script:'no'}]])
    assert.throws(()=>validateCases([{name:'示例',steps:bad}]));
  const task={messages:[{role:'user',text:'改成新版',automated:true}],inputSeq:2,suite:{input:1,cases}};
  const plan={cases:[{name:'新装',steps}]};
  const revise=()=>reviseCases(task,'LAB '+JSON.stringify(plan));
  assert.throws(revise);
  plan.replace=[{name:'新装',reason:'调整界面',quote:'没有说过'}];
  assert.throws(revise);
  plan.replace[0].quote='改成新版';
  const next=revise();
  assert.equal(next.cases.length,2);
  assert.deepEqual(next.changes[0].previous,cases[0]);
  assert.ok(next.automated);
});

for(const [name,html,expected] of [
  ['填写、点击、检查存储、刷新、旧版升级',samplePage,'pass'],
  ['旧值被覆盖',samplePage.replace("(localStorage.books||'')+",''),'fix'],
  ['操作触发外部跳转',samplePage.replace('e.preventDefault();',"e.preventDefault();location.href='https://blocked.invalid/UNTRUSTED';"),'fix']
]){
  test('隔离浏览器实测 '+name,{timeout:95000},async t=>{
    const report=await checkBrowser(fixture(t,html));
    if(report.status==='skip')return t.skip(report.summary);
    assert.equal(report.status,expected,report.summary);
    assert.doesNotMatch(report.summary,/UNTRUSTED|天文图鉴/);
    if(expected==='pass')assert.deepEqual(report.runs.map(r=>[r.width,r.index]),[[375,0],[375,1],[1280,0],[1280,1]]);
    else assert.match(report.summary,/场景 .*第 .*步/);
  });
}

test('原单浏览器回路先写测试，返工保留原例，工具不通过时不重复静态审查',{timeout:95000},async t=>{
  const {execute}=await import('../steer-engine-management/lab/lead.mjs');
  const cwd=realpathSync.native(mkdtempSync(join(tmpdir(),'lab-web-cycle-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const lead='项目经理',tester='测试工程师',dev='前端工程师',reviewer='代码审查工程师';
  const roles=[lead,tester,dev,reviewer].map(name=>({name,skills:[],promptVersion:'v1',prompt:'fixture'}));
  const task={lead,catalog:{roles},threads:{},protocol:2,scope:'trial',agents:[],pending:[],messages:[{role:'user',text:'为书入库'}],
    version:0,inputSeq:1,checks:0,files:[],status:'running'};
  const calls=[];
  let leadTurns=0,writes=0;
  const invoke=async({prompt,readOnly,threadId})=>{
    const role=prompt.match(/^岗位 (\S+) /m)[1];
    calls.push(role);
    assert.equal(readOnly,role!==dev);
    let text;
    if(role===lead){
      text='安排中\nLAB '+JSON.stringify(++leadTurns%2?
        {action:'delegate',delivery:'web',jobs:[{role:dev,goal:'交付网页',write:true}]}:{action:'review'});
    }else if(role===tester){
      text='LAB '+JSON.stringify({cases:[cases[task.inputSeq-1]]});
    }else if(role===dev){
      assert.match(prompt,/新装/);
      if(++writes===3){
        assert.equal(threadId,dev);
        assert.match(prompt,/场景 2 .*步/);
      }
      writeFileSync(join(cwd,'index.html'),writes<3?samplePage.replace("(localStorage.books||'')+",''):samplePage);
      text='写入完成';
    }else text='已核实\nLAB PASS';
    return {threadId:role,text};
  };
  const args={task,cwd,invoke,signal:new AbortController().signal,save(){},control(){},stream(){}};
  try{await execute(args);}
  catch(e){if(task.browser?.status==='skip')return t.skip(task.browser.summary);throw e;}
  assert.equal(task.status,'review');
  task.messages.push({role:'user',text:'旧书也要留着',rejectedVersion:1});
  task.status='running';task.inputSeq++;
  await execute(args);
  assert.equal(task.version,2);
  assert.equal(task.suite.cases.length,2);
  assert.equal(task.browser.runs.length,4);
  assert.deepEqual(task.proofs.map(p=>p.key+'-'+p.status),['browser-pass','baseline-fix','browser-fix','browser-pass']);
  assert.deepEqual(calls,[lead,tester,dev,lead,reviewer,lead,tester,dev,lead,dev,reviewer]);
});
