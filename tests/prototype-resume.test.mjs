import {afterEach,test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {prototypeSet,verifySet} from '../steer-engine-management/development-preflight.mjs';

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
        if(command==='check-ignore')return '';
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

// 只回收本用例由 mkdtemp 创建的独占目录，包括断言失败的情况。
const homes=new Set();
afterEach(()=>{
  for(const home of homes){
    rmSync(home,{recursive:true,force:true});
    homes.delete(home);
  }
});

function fixture(extra=false,size=2**21){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'set-')));
  homes.add(home);
  const task=randomUUID(),projectId=randomUUID(),repo={kind:'docs',path:'org/demo',branch:'develop'};
  const prefix='docs/'+repo.path,entry='ui/home.html',script='ui/src/site.js',css='ui/src/site.css';
  const build='ui/src/build-page.py';
  const shellRead=extra?"Path('shell.js').read_text()+":'';
  const files=value=>new Map([[build,"from pathlib import Path\ntarget=Path('../home.html')\ntarget.write_text("+shellRead+"Path('site.js').read_text()+Path('site.css').read_text())"],
    ...(extra?[['ui/src/shell.js','shell('+value+')']]:[]),
    [script,value+'()'],[css,'body{color:'+value+'}'],
    [entry,'x'.repeat(size)+(extra?'<script>shell('+value+')</script>':'')+'<script>'+value+'()</script><style>body{color:'+value+'}</style>']]);
  const base=files('red'),set=prototypeSet(build,n=>base.get(n));
  async function round(attempt,project=projectId,missing){
    const parent=join(home,'.steer-tasks',task);
    mkdirSync(parent,{recursive:true});
    const path=mkdtempSync(join(parent,'round-')),cwd=join(path,'workspace'),dir=join(cwd,prefix);
    mkdirSync(join(dir,'ui/src'),{recursive:true});
    for(const [name,body] of base)if(name!==missing)writeFileSync(join(dir,name),body);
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

test('同一模拟赋值在保存、预检、候选和归档都拒绝',async()=>{
  const {fileIssue,checkSets}=await import('../steer-engine-management/development-preflight.mjs');
  const {round,change,home}=fixture(),scope=await round(1);
  change(scope,'令'+'牌="invalid";demo');
  const name=scope.changes[0];
  assert.equal((await saveWorkDraft(home,scope)).saved,false);
  assert.equal(await checkpoint(scope,permitted,sensitive)===null,true);
  assert.ok(fileIssue(name,readFileSync(join(scope.cwd,name),'utf8'),0,scope.repos));
  assert.throws(()=>checkSets(scope.repos,scope.changes.map(name=>({
    name,sha256:createHash('sha256').update(readFileSync(join(scope.cwd,name))).digest('hex')
  })),scope.cwd),/安全检查/);
  const clean=await round(1);
  change(clean,'pass'+'word:!0,range:!0;demo');
  assert.ok((await saveWorkDraft(home,clean)).saved);
  assert.ok(await checkpoint(clean,permitted,sensitive));
});

test('两轮启动前停止，必须逐轮确认没有写入',async()=>{
  const {round,home,change}=fixture();
  const prove=s=>saveWorkDraft(home,s,undefined,true);
  assert.ok((await prove(await round(1))).saved);
  const second=await round(2);
  assert.equal((await prove(second)).saved,false);
  assert.ok((await restoreWorkDraft(home,second)).prestart);
  assert.ok((await prove(second)).saved);
  const third=await round(3);
  assert.ok((await restoreWorkDraft(home,third)).prestart);
  change(third,'bad');
  assert.equal((await prove(third)).saved,false);
  assert.ok(!(await restoreWorkDraft(home,await round(4))).prestart);
});

test('恢复前分别诊断缺件、基线漂移和混版，保留原件',async()=>{
  const {round,home,change,check}=fixture(),first=await round(1);
  change(first,'blue');
  assert.ok((await saveWorkDraft(home,first)).saved);
  const moved=await round(2);
  moved.repos[0].before='b'.repeat(40);
  assert.match((await restoreWorkDraft(home,moved)).summary,/基线漂移/);
  check(moved,'red');
  for(const [reason,missing] of [[/基线漂移/],[/缺件.*site.js/,'ui/src/site.js'],[/混版/]]){
    const scope=await round(2,undefined,missing);
    const repo=scope.repos[0],set=structuredClone(repo.prototypeSet);
    repo.prototypeSet=set;
    if(reason.source==='基线漂移')set.pins[set.entry]='0'.repeat(64);
    if(reason.source==='混版')set.shell='0'.repeat(64);
    const result=await restoreWorkDraft(home,scope);
    assert.equal(result.restored,false);
    assert.match(result.summary,reason);
    if(!missing)check(scope,'red');
    else{
      assert.throws(()=>readFileSync(join(repo.dir,missing)),{code:'ENOENT'});
      assert.ok(readFileSync(join(repo.dir,set.entry),'utf8').includes('red()'));
    }
  }
});

const reviewHooks=registerHooks({resolve(spec,ctx,next){
  if(spec==='./development-github.mjs'&&ctx.parentURL.endsWith('/rd-checks.mjs?review')){
    const mock='export class DeliveryError extends Error{};export const git=r=>r.tracked';
    return {url:'data:text/javascript,'+encodeURIComponent(mock),shortCircuit:true};
  }
  return next(spec,ctx);
}});
const {select,validateChecks}=await import('../steer-engine-management/rd-checks.mjs?review');
reviewHooks.deregister();

function review(key,name,sha256){
  const event='9';
  return {cwd:'work',input:{handoff:{},githubDelivery:true,config:{type:'rd.review',key},previous:[{event}]},
    readSet:{index:[{event,files:[{name,sha256}]}],files:[{local:'work/input/9/'+name,sha256}]}};
}
test('同名评审副本须匹配冻结摘要',async()=>{
  const repo={prefix:'docs/a/b',prototypeSet:{entry:'page.html',pins:{'page.html':'a'.repeat(64)}}};
  const plan=char=>select({...review(52,'docs/a/b/page.html',char.repeat(64)),repos:[repo]});
  await assert.rejects(plan('b'),/摘要/);
  assert.equal((await plan('a')).review.sha256,'a'.repeat(64));
});
test('混合仓审查仅对服务改件要求实测',async()=>{
  const repos=[{kind:'code',prefix:'code/a/service',tracked:'pom.xml'},{kind:'code',prefix:'code/a/plugin',tracked:'a.mjs'}];
  const plan=name=>select({...review(32,name,'c'.repeat(64)),repos});
  assert.equal(await plan('code/a/plugin/a.mjs'),undefined);
  const verification={plan:await plan('code/a/service/App.java'),evidence:new Map(),failures:new Map()};
  assert.throws(()=>validateChecks({verification,input:{config:{key:32}}},{files:[]},false),/尚未完成实测/);
});

for(const mode of ['四件','六件双来源','六件仅草稿来源']){
test(mode+'按冻结记录补接增量外壳并连续保存，缺证据不写入',async()=>{
  const {home,round,change,check}=fixture(true);
  const old=await round(1);
  delete old.repos[0].prototypeSet;
  change(old,'green');
  const entry=join(old.cwd,old.changes.at(-1));
  writeFileSync(entry,'<!--增量-->'+readFileSync(entry,'utf8'));
  const notes=mode==='四件'?[]:['ui/规范一.md','ui/规范二.md'].map(n=>old.repos[0].prefix+'/'+n);
  for(const n of notes){
    writeFileSync(join(old.cwd,n),'规范内容 '+n);
    old.changes.push(n);
  }
  const saved=await saveWorkDraft(home,old);
  assert.equal(saved.omitted,3);
  assert.equal(saved.count,1+notes.length);
  const current=await round(2),repo=current.repos[0];
  const doc=current.doc=join(current.cwd,'../../record/doc');
  mkdirSync(join(doc,'1'),{recursive:true});
  const work={task:old.task,event:'1',step:1,workspace:old.cwd.split('/').slice(-2).join('/'),
    repos:[{prefix:repo.prefix,base:repo.before}]};
  const store=()=>writeFileSync(join(doc,'work-1.json'),JSON.stringify(work));
  store();
  current.input.handoff=mode==='六件仅草稿来源'?{version:'1'}:{version:'1',resumeFrom:'1'};
  current.input.branchPolicy.heads=[[repo.before,repo.before]];
  writeFileSync(join(doc,'read-1.json'),JSON.stringify({event:'1',version:'1',notes:[]}));
  const name='核验.txt',report=old.changes.slice(0,4).map(n=>n+' '+createHash('sha256').update(readFileSync(join(old.cwd,n))).digest('hex')).join('\n');
  writeFileSync(join(doc,'1',name),report);
  const archived=notes.map(n=>{
    const bytes=readFileSync(join(old.cwd,n));
    mkdirSync(join(doc,'1',repo.prefix,'ui'),{recursive:true});
    writeFileSync(join(doc,'1',n),bytes);
    return {name:n,sha256:createHash('sha256').update(bytes).digest('hex')};
  });
  for(const image of ['改前一.png','改前二.png']){
    writeFileSync(join(doc,'1',image),'fixture');
    archived.push({name:image,sha256:createHash('sha256').update('fixture').digest('hex')});
  }
  writeFileSync(join(old.cwd,'steer-result-1-1.json'),JSON.stringify({task:old.task,event:'1',handoff:[],
    files:[...archived,{name,sha256:createHash('sha256').update(report).digest('hex')}]}));
  for(const mismatch of [{step:2},{task:randomUUID()},{event:'3'},{repos:[{prefix:repo.prefix,base:'b'.repeat(40)}]}]){
    writeFileSync(join(doc,'work-1.json'),JSON.stringify({...work,...mismatch}));
    assert.equal((await restoreWorkDraft(home,current)).restored,false);
    check(current,'red');
  }
  store();
  current.input.handoff.version='2';
  assert.equal((await restoreWorkDraft(home,current)).restored,false);
  check(current,'red');
  current.input.handoff.version='1';
  writeFileSync(join(doc,'1',name),report.slice(1));
  assert.equal((await restoreWorkDraft(home,current)).restored,false);
  check(current,'red');
  writeFileSync(join(doc,'1',name),report);
  const handoff=current.input.handoff;
  current.input.handoff={version:'1',resumeFrom:'9'};
  assert.equal((await restoreWorkDraft(home,current)).restored,false);
  current.input.handoff=handoff;
  if(notes.length){
    const path=join(doc,'1',notes[0]);
    writeFileSync(path,'其他版本');
    assert.equal((await restoreWorkDraft(home,current)).restored,false);
    check(current,'red');
    writeFileSync(path,readFileSync(join(old.cwd,notes[0])));
  }
  const result=await restoreWorkDraft(home,current);
  assert.ok(result.restored,result.summary);
  assert.match(result.summary,/未验收/);
  for(const n of old.changes)assert.ok(readFileSync(join(old.cwd,n)).equals(readFileSync(join(current.cwd,n))));
  current.changes=old.changes;
  assert.equal(await checkpoint(current,permitted,sensitive),null);
  let active=current;
  for(const attempt of [3,4]){
    active.changes=old.changes;
    assert.equal((await saveWorkDraft(home,active)).count,old.changes.length);
    active=await round(attempt);
    const resumed=await restoreWorkDraft(home,active);
    assert.match(resumed.summary,/未验收/);
    assert.equal(resumed.count,old.changes.length);
    for(const n of old.changes)assert.deepEqual(readFileSync(join(active.cwd,n)),readFileSync(join(old.cwd,n)));
  }
  active.changes=old.changes;
  const page=join(active.cwd,old.changes[3]);
  const verifyDelivery=()=>verifySet(repo.prototypeSet,n=>readFileSync(join(active.cwd,repo.prefix,n),'utf8'));
  assert.throws(verifyDelivery,/入口未同步构建|入口外壳变化/);
  writeFileSync(page,'其他页面'+readFileSync(page,'utf8'));
  assert.equal((await saveWorkDraft(home,active)).saved,false);
  const rebuilt=readFileSync(entry,'utf8').slice('<!--增量-->'.length);
  writeFileSync(page,rebuilt);
  verifyDelivery();
  assert.equal((await saveWorkDraft(home,active)).count,old.changes.length);
});
}

// 生成旧版已收下的模拟草稿，仅旧写入器不做内容扫描。读回使用当前实现。
const legacyHooks=registerHooks({resolve(spec,ctx,next){
  if(spec==='mqtt')return {url:'data:text/javascript,export default {}',shortCircuit:true};
  if(ctx.parentURL?.endsWith('rd-draft.mjs?oldWriter')){
    if(spec==='./development-preflight.mjs'){
      const url=new URL(spec,ctx.parentURL).href;
      const code='export * from '+JSON.stringify(url)+'; export const verifySet=()=>{},fileIssue=()=>""';
      return {url:'data:text/javascript,'+encodeURIComponent(code),shortCircuit:true};
    }
    if(spec==='./development-github.mjs'){
      const code='export class DeliveryError extends Error{};export const validate=()=>{},changedFiles=s=>s.changes,git=r=>r.before';
      return {url:'data:text/javascript,'+encodeURIComponent(code),shortCircuit:true};
    }
  }
  return next(spec,ctx);
}});
const oldWriter=await import('../steer-engine-management/rd-draft.mjs?oldWriter');
const {prove}=await import('../steer-engine-management/development-work.mjs');
const {planPush}=await import('../steer-engine-management/development-github.mjs');
legacyHooks.deregister();

for(const field of ['password','secret','api_key']){
  test('带引号字段拒绝进入交付链路 '+field,async()=>{
    const {fileIssue,checkSets,prototypeGuide}=await import('../steer-engine-management/development-preflight.mjs');
    const value=JSON.stringify({[field]:'invalid-example'});
    for(const standalone of [true,false]){
      const {round,home}=fixture(false,32);
      const page='<nav>首页</nav><main><h1>订单</h1><p>等待付款</p><button>刷新</button></main>';
      async function prepare(attempt){
        const scope=await round(attempt),repo=scope.repos[0];
        if(standalone){
          writeFileSync(join(repo.dir,'ui/home.html'),page);
          prototypeGuide(repo,['ui/home.html'],()=>page);
        }
        return scope;
      }
      const scope=await prepare(1),repo=scope.repos[0];
      await oldWriter.captureInputs(scope);
      const files=(standalone?['ui/home.html']:['ui/home.html','ui/src/site.js']).map(relative=>{
        const name=repo.prefix+'/'+relative,path=join(scope.cwd,name);
        const text=readFileSync(path,'utf8').replace(standalone?'等待付款':'red()',value);
        writeFileSync(path,text);
        scope.changes.push(name);
        assert.ok(fileIssue(name,text,0,scope.repos),relative);
        return {name,sha256:createHash('sha256').update(text).digest('hex')};
      });
      assert.equal((await saveWorkDraft(home,scope)).saved,false);
      assert.equal(await checkpoint(scope,permitted,sensitive),null);
      assert.throws(()=>checkSets(scope.repos,files,scope.cwd),/安全检查/);
      scope.name='result.json';
      const summary='检查订单原型交付结果';
      writeFileSync(join(scope.cwd,scope.name),JSON.stringify({event:scope.event,task:scope.task,
        summary,evidence:summary,outcome:'completed',files}));
      assert.throws(()=>prove(scope,summary),/安全检查/);
      await assert.rejects(planPush(scope,files),/安全检查/);
      assert.ok((await oldWriter.saveWorkDraft(home,scope)).saved);
      const target=await prepare(2);
      const result=await restoreWorkDraft(home,target);
      assert.equal(result.restored,false);
      assert.match(result.summary,/安全检查/);
      for(const {name} of files)assert.ok(!readFileSync(join(target.cwd,name),'utf8').includes(value));
    }
  });
}

test('组件布尔配置可恢复和只读归档，附加私有路径仍被拒绝',async()=>{
  const {round,change,check,home}=fixture(false,32);
  const scope=await round(1);
  const component='pass'+'word:!0,range:!0;demo';
  change(scope,component);
  assert.ok((await saveWorkDraft(home,scope)).saved);
  const next=await round(2);
  assert.ok((await restoreWorkDraft(home,next)).restored);
  check(next,component);
  scope.doc=home;
  scope.name='result.json';
  const files=scope.changes.map(name=>({
    name,sha256:createHash('sha256').update(readFileSync(join(scope.cwd,name))).digest('hex')
  }));
  const summary='保留订单页面的组件配置';
  writeFileSync(join(scope.cwd,scope.name),JSON.stringify({event:scope.event,task:scope.task,
    summary,evidence:summary,outcome:'completed',files}));
  assert.ok(prove(scope,summary));
  const {fileIssue}=await import('../steer-engine-management/development-preflight.mjs');
  for(const {name,sha256} of files){
    const bytes=readFileSync(join(home,scope.event,name));
    assert.equal(createHash('sha256').update(bytes).digest('hex'),sha256);
    assert.ok(fileIssue(name,bytes.toString()+'/Us'+'ers/demo',0,scope.repos));
  }
});
