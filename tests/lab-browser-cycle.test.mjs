import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execute,digest} from '../steer-engine-management/lab/lead.mjs';

const lead='项目经理',reviewer='代码审查工程师',maker='前端工程师';
function start(t){
  const cwd=realpathSync.native(mkdtempSync(join(tmpdir(),'lab-preview-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const catalog={roles:[lead,reviewer,maker].map(name=>({name,prompt:'test',promptVersion:'1',skills:[]}))};
  const task={lead,catalog,messages:[{role:'user',text:'做个小网页'}],pending:[],agents:[],files:[],
    threads:{},inputSeq:0,checks:0,version:0,status:'running'};
  writeFileSync(join(cwd,'index.html'),'<div>待修正</div>');
  return {task,cwd,save(){},stream(){},control(){},signal:new AbortController().signal};
}
const plan={action:'delegate',jobs:[{role:maker,goal:'修复遮挡',write:true}]};
test('浏览器检测到遮挡时，即使静态审查通过也须原任务修正并重新核验',async t=>{
  const job=start(t);
  let leads=0,qa=0,checks=0,modified=false;
  const invoke=async({prompt,readOnly})=>{
    const role=prompt.match(/^岗位 (\S+) /m)[1];
    let text;
    if(role===lead){
      leads++;
      if(leads===2)assert.match(prompt,/页面遮挡/);
      text='检查中\nLAB '+JSON.stringify(leads===2?plan:{action:'review'});
    }else if(role===reviewer){
      assert.ok(readOnly);
      qa++;
      text='静态通过\nLAB PASS';
    }else{
      assert.equal(role,maker);
      assert.equal(readOnly,false);
      writeFileSync(join(job.cwd,'index.html'),'<button>可用</button>');
      modified=true;
      text='修正完成';
    }
    return {text,threadId:role};
  };
  await execute({...job,invoke,browser:async()=>{
    checks++;
    return modified?{status:'pass',summary:'首屏核验通过'}:{status:'fix',summary:'页面遮挡'};
  }});
  const {task}=job;
  assert.deepEqual([task.status,task.version,qa,checks,leads],['review',1,2,2,3]);
  assert.equal(task.browser.status,'pass');
  assert.equal(task.browser.digest,digest(task.files));
});
test('缺运行器仍能交回原件，保留未实测标识',async t=>{
  const job=start(t);
  await execute({...job,browser:async()=>({status:'skip',summary:'缺浏览器，未实测'}),
    invoke:async({prompt})=>({text:prompt.includes('岗位 '+lead)?'送审\nLAB {"action":"review"}':'静态通过\nLAB PASS',threadId:'a'})});
  assert.equal(job.task.status,'review');
  assert.equal(job.task.browser.status,'skip');
  assert.ok(job.task.pending.some(x=>x.result.includes('未实测')&&x.pass===false));
});
