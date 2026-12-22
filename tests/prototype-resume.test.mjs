import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {prototypeSet} from '../steer-engine-management/development-preflight.mjs';

// 只模拟版本库的查询结果。草稿存储、身份校验、解密和文件读写均走生产实现。
const hooks=registerHooks({resolve(spec,ctx,next){
  if(spec==='mqtt')return {url:'data:text/javascript,export default {}',shortCircuit:true};
  if(spec==='./development-github.mjs'&&/\/(rd-draft|development-handoff)\.mjs$/.test(ctx.parentURL)){
    const adapter=`
      export class DeliveryError extends Error {}
      export const validate=rows=>{if(rows.length!==1)throw Error()};
      export const changedFiles=async scope=>scope.changes;
      export function git(repo,command){
        if(command==='rev-parse')return repo.before;
        if(command!=='diff-index')throw Error(command);
      }`;
    return {url:'data:text/javascript,'+encodeURIComponent(adapter),shortCircuit:true};
  }
  return next(spec,ctx);
}});
const {captureInputs,saveWorkDraft,restoreWorkDraft}=await import('../steer-engine-management/rd-draft.mjs');
const {checkpoint}=await import('../steer-engine-management/development-handoff.mjs');
const {unpack}=await import('../steer-engine-management/development-bundle.mjs');
const {permitted,sensitive}=await import('../steer-engine-management/development-preflight.mjs');
hooks.deregister();

function fixture(){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'set-')));
  const task=randomUUID(),projectId=randomUUID(),repo={kind:'docs',path:'org/demo',branch:'develop'};
  const prefix='docs/'+repo.path,entry='ui/home.html',script='ui/src/site.js',css='ui/src/site.css';
  const build='ui/src/build-page.py';
  const files=value=>new Map([[build,"target=Path('../home.html')\nPath('site.js').read_text()+Path('site.css').read_text()"],
    [script,value+'()'],[css,'body{color:'+value+'}'],
    [entry,'x'.repeat(2**21)+'<script>'+value+'()</script><style>body{color:'+value+'}</style>']]);
  const base=files('red'),set=prototypeSet(build,n=>base.get(n));
  async function round(attempt,project=projectId){
    const parent=join(home,'.steer-tasks',task);
    mkdirSync(parent,{recursive:true});
    const path=mkdtempSync(join(parent,'round-')),cwd=join(path,'workspace'),dir=join(cwd,prefix);
    mkdirSync(join(dir,'ui/src'),{recursive:true});
    for(const [name,body] of base)writeFileSync(join(dir,name),body);
    const input={task,step:1,attempt,config:{key:3,type:'rd.design'},githubDelivery:true,authorizedAction:false,
      repositories:[repo],target:'test / local',branchPolicy:{skill:'@role/steer-branch-management',version:'1',cleanupVersion:1},
      workDraft:{projectId:project,requirementId:'0',resumeFrom:attempt>1?String(attempt-1):undefined}};
    const scope={task,input,home,cwd,event:String(attempt),githubLogin:'fixture',firstClaim:true,
      draftWorker:{engineId:'1',workerKey:'local',clientId:'fixture'},changes:[],
      repos:[{...repo,dir,prefix,prototypeSet:set,meta:mkdtempSync(join(path,'git-')),ref:'refs/heads/steer/'+task+'/docs',
        before:'a'.repeat(40),remote:''}]};
    await captureInputs(scope);
    return scope;
  }
  function change(scope,color){
    for(const [name,text] of files(color)){
      if(name===build)continue;
      writeFileSync(join(scope.cwd,prefix,name),text);
      scope.changes.push(prefix+'/'+name);
    }
  }
  function check(scope,color){
    for(const [name,text] of files(color))assert.ok(readFileSync(join(scope.cwd,prefix,name)).equals(Buffer.from(text)),name);
  }
  return {home,round,change,check};
}

test('连续两轮保存与逐字恢复，拒绝其他项目和漏件',async()=>{
  const {home,round,change,check}=fixture();
  let current=await round(1);
  for(const [attempt,color] of [[2,'blue'],[3,'green']]){
    change(current,color);
    assert.equal((await saveWorkDraft(home,current)).count,3);
    const other=await round(attempt,randomUUID());
    assert.equal((await restoreWorkDraft(home,other)).restored,false);
    check(other,'red');
    const moved=await round(attempt);
    moved.task=randomUUID();
    assert.equal((await restoreWorkDraft(home,moved)).restored,false);
    check(moved,'red');
    current=await round(attempt);
    assert.equal((await restoreWorkDraft(home,current)).restored,true);
    check(current,color);
  }
  change(current,'white');
  current.changes.pop();
  assert.equal((await saveWorkDraft(home,current)).saved,false);
});
test('只有启动前无写入才可出具空轮证明',async()=>{
  const {home,round,change}=fixture();
  const dirty=await round(1);
  change(dirty,'black');
  assert.equal((await saveWorkDraft(home,dirty,undefined,true)).saved,false);
  assert.equal((await saveWorkDraft(home,await round(1),undefined,true)).saved,true);
  assert.equal((await restoreWorkDraft(home,await round(2))).prestart,true);
});

test('旧稿仅保留样式时，缺少同源交接必须拒绝，齐备才恢复',async()=>{
  const {home,round,change,check}=fixture();
  const previous=await round(1);
  delete previous.repos[0].prototypeSet;
  change(previous,'green');
  const saved=await saveWorkDraft(home,previous);
  assert.equal(saved.omitted,2);
  const current=await round(2);
  assert.equal((await restoreWorkDraft(home,current)).restored,false);
  check(current,'red');
  const {createHash}=await import('node:crypto');
  const copies=[],files=[];
  for(const name of previous.changes){
    const local=join(current.cwd,'handoff','1',name);
    const bytes=readFileSync(join(previous.cwd,name));
    const sha256=createHash('sha256').update(bytes).digest('hex');
    mkdirSync(join(local,'..'),{recursive:true});
    writeFileSync(local,bytes);
    files.push({name,sha256});
    copies.push({local,sha256});
  }
  current.readSet={index:[{draft:true,event:'1',step:1,files}],files:copies};
  assert.equal((await restoreWorkDraft(home,current)).restored,true);
  check(current,'green');
});

test('跨节点归档必须含同版入口和全部资源，混版拒绝打包',async()=>{
  const {round,change}=fixture();
  const scope=await round(1);
  change(scope,'green');
  const bundle=await checkpoint(scope,permitted,sensitive);
  const files=unpack(bundle);
  assert.equal(files.length,3);
  for(const {name,content} of files)assert.ok(readFileSync(join(scope.cwd,name)).equals(Buffer.from(content)));
  writeFileSync(join(scope.cwd,scope.changes[0]),'wrong()');
  assert.equal(await checkpoint(scope,permitted,sensitive),null);
});
