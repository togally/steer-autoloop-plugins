import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {captureInputs,saveWorkDraft,restoreWorkDraft} from '../steer-engine-management/rd-draft.mjs';

function fixture(t,prototype=false){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'steer-rd-draft-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const task=randomUUID(),projectId=randomUUID();
  const worker={engineId:'123',workerKey:'node',clientId:'test-steer-worker-'+'a'.repeat(32)};
  const login='test';
  const kind=prototype?'docs':'code';
  const repo={kind,path:'team/notes',branch:'main'};
  const prefix=kind+'/'+repo.path;
  const ref='refs/heads/steer/'+task+'/'+kind;
  const relative=prototype?'原型/主页.html':'src/Notes.java';
  const git=(dir,meta,...args)=>execFileSync('git',['--git-dir='+meta,'--work-tree='+dir,
    '-c','core.hooksPath=/dev/null','-c','user.name=Test','-c','user.email=test@example.org',...args],
    {cwd:dir,encoding:'utf8',stdio:'pipe'}).trim();
  const seed=join(home,'seed'),meta=join(home,'origin.git');
  mkdirSync(seed);
  git(seed,meta,'init','--template=');
  const put=(dir,name,text)=>{
    mkdirSync(join(dir,name,'..'),{recursive:true});
    writeFileSync(join(dir,name),text);
  };
  put(seed,relative,'original');
  put(seed,'.gitignore','ignored.js\n');
  git(seed,meta,'add','.');
  git(seed,meta,'commit','-m','Initial');
  const before=git(seed,meta,'rev-parse','HEAD');
  const base=join(home,'work','.steer-tasks',task);
  mkdirSync(base,{recursive:true});
  async function round(attempt=1,modify=()=>{}){
    const folder=mkdtempSync(join(base,'round-')),cwd=join(folder,'workspace');
    const dir=join(cwd,prefix), local=mkdtempSync(join(folder,'git-'));
    mkdirSync(dir,{recursive:true});
    git(dir,local,'init','--template=');
    git(dir,local,'fetch','--quiet','--no-tags',meta,before);
    git(dir,local,'update-ref','HEAD',before);
    git(dir,local,'read-tree',before);
    git(dir,local,'checkout-index','--all');
    const input={task,config:{key:prototype?3:8,type:prototype?'rd.design':'rd.develop'},
      githubDelivery:true,authorizedAction:false,step:5,attempt,target:'agent / node',
      repositories:[repo],branchPolicy:{skill:'@role/steer-branch-management',version:'1',cleanupVersion:1},
      title:'笔记',goal:'对齐现有风格',agreedScenario:{scenario:'打开列表'},
      workDraft:{projectId,requirementId:'5',...(attempt>1?{resumeFrom:'11'}:{})}};
    const scope={home,task,cwd,event:String(10+attempt),input,githubLogin:login,draftWorker:{...worker},
      repos:[{...repo,meta:local,dir,prefix,ref,before,remote:before,method:'gh'}]};
    modify(scope,input);
    await captureInputs(scope);
    return {...scope};
  }
  return {home,round,put,relative,prefix,git};
}

test('只恢复受阻时的变更源码，不缓存凭据、忽略项、链接、大文件或二进制，也不改 Git 索引',async t=>{
  const {home,round,relative,put,git}=fixture(t);
  const first=await round(),root=first.repos[0].dir;
  assert.equal(statSync(join(home,'steer-node/work-drafts')).mode&0o777,0o700);
  put(root,relative,'draft source');
  put(root,'src/new/文件.java','新内容');
  put(root,'src/api.js','const apiKey = "not-a-real-secret";');
  put(root,'src/样例.java','// 密钥：演示');
  put(root,'src/private.js','example');
  put(root,'cache/Test.java','cache');
  put(root,'node_modules/pkg/api.js','cache');
  put(root,'ignored.js','ignored');
  put(root,'huge.js',Buffer.alloc(1024*1024+1,'a'));
  put(root,'binary.js',Buffer.from([0,1,2]));
  put(root,'bad.js',Buffer.from([255]));
  put(root,'configuration.yml','password: hidden');
  const outside=join(home,'outside');
  writeFileSync(outside,'alone');
  symlinkSync(outside,join(root,'linked.js'));
  linkSync(outside,join(root,'hard.java'));
  const saved=await saveWorkDraft(home,first);
  assert.equal(saved.saved,true);
  assert.equal(saved.count,2);
  const archive=join(home,'steer-node/work-drafts/11.draft');
  assert.equal(statSync(archive).mode&0o777,0o600);
  assert.equal(readFileSync(archive).includes(Buffer.from('draft source').toString('base64')),false);
  assert.equal((await saveWorkDraft(home,first)).saved,false);
  const second=await round(2),repo=second.repos[0];
  const restored=await restoreWorkDraft(home,second);
  assert.equal(restored.restored,true);
  assert.equal(restored.count,2);
  assert.equal(readFileSync(join(repo.dir,relative),'utf8'),'draft source');
  assert.equal(readFileSync(join(repo.dir,'src/new/文件.java'),'utf8'),'新内容');
  assert.equal(readFileSync(outside,'utf8'),'alone');
  assert.equal(existsSync(join(repo.dir,'src/api.js')),false);
  assert.equal(git(repo.dir,repo.meta,'rev-parse','HEAD'),repo.before);
  assert.equal(git(repo.dir,repo.meta,'diff','--cached','--name-only'),'');
  assert.equal((await restoreWorkDraft(home,second)).restored,false);
  const third=await round(3,(_,i)=>i.workDraft.resumeFrom='12');
  assert.equal((await saveWorkDraft(home,second)).saved,true);
  assert.equal((await restoreWorkDraft(home,third)).restored,true);
});

test('只接紧邻原轮并绑定原项目、任务、需求、步骤、分支、账号和正式接入代次',async t=>{
  const {home,round,relative,put}=fixture(t);
  const first=await round();
  put(first.repos[0].dir,relative,'test');
  assert.equal((await saveWorkDraft(home,first)).saved,true);
  assert.equal((await restoreWorkDraft(home,await round(3))).restored,false);
  const valid=await round(2);
  for(const change of [
    (_,i)=>delete i.workDraft.resumeFrom,(_,i)=>i.workDraft.resumeFrom='../11',
    (_,i)=>i.workDraft.resumeFrom='8',(_,i)=>i.workDraft.projectId=randomUUID(),
    (_,i)=>i.workDraft.requirementId='6',(_,i)=>i.agreedScenario.scenario='打开详情',(_,i)=>i.userDecisions=['取消列表'],
    (_,i)=>i.task=randomUUID(),(_,i)=>i.step++,(_,i)=>i.config.key=9,
    (_,i)=>i.target='other / node',(_,i)=>i.kickoff=true,(_,i)=>i.authorizedAction=true,
    (_,i)=>i.deliveryOnly='11',(_,i)=>i.migration={},(_,i)=>i.githubDelivery=false,
    s=>s.githubLogin='other',s=>s.repos[0].before='c'.repeat(40),
    s=>s.repos[0].ref='refs/heads/other',s=>s.repos[0].branch='other',
    s=>s.draftWorker.engineId='333',s=>s.draftWorker.clientId='qa-steer-worker-'+'c'.repeat(32),
    s=>delete s.draftWorker.clientId,(_,i)=>i.handoff={resumeFrom:'7'},(_,i)=>i.feedback='重新按新需求做',
    s=>delete s.draftWorker
  ]){
    const second=structuredClone(valid);
    change(second,second.input);
    await captureInputs(second);
    assert.equal((await restoreWorkDraft(home,second)).restored,false,change.toString());
    assert.equal(readFileSync(join(second.repos[0].dir,relative),'utf8'),'original');
  }
  assert.equal((await restoreWorkDraft(home,valid)).restored,true);
  assert.equal(readFileSync(join(valid.repos[0].dir,relative),'utf8'),'test');
});

test('从主线开始的交互分析按原 SHA 接续，任务分支出现或基线变化即拒绝',async t=>{
  const {home,round,relative,put,git}=fixture(t,true);
  const baseOnly=(s,i)=>{
    i.config={key:58,type:'rd.role.design',stepType:'rd.design'};
    s.repos[0].remote='';
    // 旁边的链接会使整轮快照失效，但可以逐个比对正常文件与固定的 Git 对象。
    symlinkSync(home,join(s.cwd,'unrelated'));
  };
  const first=await round(1,baseOnly);
  assert.equal(first.originalFiles,null);
  put(first.repos[0].dir,relative,'<html>设计草稿</html>');
  assert.equal((await saveWorkDraft(home,first)).saved,true);
  const branch=await round(2,(s,i)=>{
    baseOnly(s,i);
    s.repos[0].remote=s.repos[0].before;
  });
  assert.equal((await restoreWorkDraft(home,branch)).restored,false);
  const moved=await round(2,(s,i)=>{
    baseOnly(s,i);
    const r=s.repos[0];
    git(r.dir,r.meta,'commit','--allow-empty','-m','new baseline');
    r.before=git(r.dir,r.meta,'rev-parse','HEAD');
  });
  assert.equal((await restoreWorkDraft(home,moved)).restored,false);
  const next=await round(2,baseOnly);
  assert.equal((await restoreWorkDraft(home,next)).restored,true);
  assert.equal(readFileSync(join(next.repos[0].dir,relative),'utf8'),'<html>设计草稿</html>');
});

test('原型草稿恢复前先核对全部现场，拒绝覆盖他人修改、外链路径和损坏的草稿',async t=>{
  const {home,round,put,relative}=fixture(t,true);
  const first=await round();
  put(first.repos[0].dir,relative,'<html>草稿</html>');
  put(first.repos[0].dir,'demo/new.html','<html>页面</html>');
  put(first.repos[0].dir,'demo/block.java','bad');
  assert.equal((await saveWorkDraft(home,first)).count,2);
  const second=await round(2);
  put(second.repos[0].dir,relative,'他人改动');
  assert.equal((await restoreWorkDraft(home,second)).restored,false);
  assert.equal(readFileSync(join(second.repos[0].dir,relative),'utf8'),'他人改动');
  assert.equal(existsSync(join(second.repos[0].dir,'demo/new.html')),false);
  const linked=await round(2);
  symlinkSync(home,join(linked.repos[0].dir,'demo'));
  assert.equal((await restoreWorkDraft(home,linked)).restored,false);
  assert.equal(existsSync(join(home,'new.html')),false);
  const clean=await round(2);
  assert.equal((await restoreWorkDraft(home,clean)).restored,true);
  assert.equal(readFileSync(join(clean.repos[0].dir,relative),'utf8'),'<html>草稿</html>');
  const archive=join(home,'steer-node/work-drafts/11.draft');
  const data=readFileSync(archive);
  data[15]^=1;
  writeFileSync(archive,data);
  assert.equal((await restoreWorkDraft(home,await round(2))).restored,false);
});

test('未开通草稿和只读派单保持原有快照规则，不初始化本地草稿',async t=>{
  const {home,round}=fixture(t);
  for(const modify of [(_,i)=>delete i.workDraft,(_,i)=>i.kickoff=true,(_,i)=>i.config.key=32]){
    const scope=await round(1,modify);
    assert.ok(scope.originalFiles instanceof Map);
    assert.equal((await saveWorkDraft(home,scope)).saved,false);
  }
  assert.equal(existsSync(join(home,'steer-node/work-drafts')),false);
});
