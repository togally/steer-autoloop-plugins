// 只加载指定节点已落盘的插件，在独立临时目录验证。不会领取任务、访问远端或改写运行中的配置。
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';

const plugin=realpathSync(process.argv[2]);
const load=name=>import(pathToFileURL(join(plugin,name+'.mjs')).href);
const {installPreflight}=await load('development-preflight');
const {confirmQuality}=await load('rd-quality');
const {confirmHandoff}=await load('development-handoff');
const {preparationFailure}=await load('worker-mqtt-bridge');
const {BranchConflictError}=await load('development-github');
const cwd=realpathSync(mkdtempSync(join(tmpdir(),'steer-recovery-')));
try {
  const input={ledger:[],handoff:{version:'1.0.0'},config:{key:51},review:{mode:'revise',items:['补正文']}};
  const task=randomUUID(),event='101',name='steer-result-3-1.json';
  const scope={cwd,doc:cwd,name,task,event,input,readSet:{files:[],index:[]},repos:[]};
  const text='样本新增项待审';
  const file={name:'需求正文.md',sha256:createHash('sha256').update(text).digest('hex')};
  writeFileSync(join(cwd,file.name),text);
  const result={task,event,handoff:[],files:[file],resolution:{request:'核对正文和来源是否一致',change:'补充正文并保留样本待审标记',basis:'已逐字核对样本原文',open:[]},
    evidence:JSON.stringify({detail:'核对样本来源',answers:[{id:1,status:'已修改',reply:'已补充正文'}]})};
  installPreflight(scope);
  function check(expected){
    writeFileSync(join(cwd,name),JSON.stringify(result));
    const run=spawnSync(process.execPath,['.steer-check.mjs'],{cwd,encoding:'utf8',timeout:10000});
    assert.equal(run.status,expected?1:0);
    if(expected)assert.match(run.stderr,expected);
    else assert.match(run.stdout,/预检通过/);
  }
  result.files=[{...file,name:'校验表.diff'}];check(/格式不支持/);
  result.files=[{...file,sha256:'0'.repeat(64)}];check(/摘要不符/);
  result.files=[file];
  result.resolution.open=['尚缺来源材料'];check(/待落实/);
  assert.throws(()=>confirmHandoff(scope,result,result.files),/待落实/);
  result.resolution.open=[];check();
  assert.ok(confirmHandoff(scope,result,result.files).digest);
  const id=randomUUID();
  const item={id,title:'核对示例',kind:'browser',status:'RESOLVED',evidence:'已核对筛选结果'};
  const source={...input,githubDelivery:true,step:3,
    quality:{version:1,kind:'browser',targets:[],due:[{id,title:item.title,kind:item.kind,action:'补齐第二种样例'}]}};
  const report={...result,outcome:'completed',quality:{version:1,items:[]}};
  assert.throws(()=>confirmQuality(source,report,{}),/逐项/);
  report.quality.items=[item];
  assert.throws(()=>confirmQuality(source,report,{}),/实测/);
  const sample={outcome:'completed',checks:{kind:'browser',passed:true}};
  confirmQuality(source,report,sample);
  assert.deepEqual(sample.quality,report.quality);
  const conflict=preparationFailure(input,new BranchConflictError('test/docs'));
  assert.equal(conflict.outcome,'cancelled');
  assert.match(conflict.summary,/^交付待核对，/);
  assert.equal(preparationFailure(input,new Error('临时故障')).outcome,'failed');
  console.log('Worker 纠错自检通过（文件格式、摘要、答复一致性、修正后交接、到期问题与实测凭据、分支冲突）');
} finally {
  rmSync(cwd,{recursive:true,force:true});
}
