import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,writeFileSync,readFileSync,realpathSync,rmSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {isolate,prove} from '../steer-engine-management/development-work.mjs';

test('跨工作区交接只接收复核过的文本，输入和摘要变化时停止',t=>{
  const root=()=>realpathSync(mkdtempSync(join(tmpdir(),'steer-proof-')));
  const a=root(),b=root();
  t.after(()=>{for(const p of [a,b])rmSync(p,{recursive:true,force:true})});
  const task=randomUUID();
  const job=()=>({rule:{},context:{events:[{id:'steer-23'}]},development:{task,step:0,attempt:1,config:{instruction:'验收'}}});
  const scope=isolate(a,job());
  const content='核对表单状态',name='评审.md';
  const digest=s=>createHash('sha256').update(s).digest('hex');
  writeFileSync(join(scope.cwd,name),content);
  const manifest={task,event:'23',evidence:'本轮核对条件与验收结果',files:[{name,sha256:digest(content)}]};
  const save=()=>writeFileSync(join(scope.cwd,scope.name),JSON.stringify(manifest));
  save();
  const receipt=prove(scope,'核验完成');
  assert.equal(receipt.hash,digest(receipt.output));
  const ledger=readFileSync(join(scope.doc,'progress.xml'),'utf8');
  assert.equal(JSON.parse(receipt.output).ledgerHash,digest(ledger));
  assert.match(ledger,/state="awaiting_review"/);
  assert.equal(readFileSync(join(scope.doc,'23',name),'utf8'),content);
  const recipient=job();
  recipient.development.previous=[receipt];
  const target=isolate(b,recipient);
  assert.equal(readFileSync(join(target.cwd,'handoff',receipt.hash,name),'utf8'),content);
  recipient.development.previous=[{output:receipt.output.replace(content,'不一致')}];
  assert.throws(()=>isolate(b,recipient));
  manifest.files[0].name='../secret.md';save();
  assert.equal(prove(scope,'无效'),undefined);
  symlinkSync(join(scope.cwd,name),join(scope.cwd,'alias.md'));
  manifest.files[0].name='alias.md';save();
  assert.throws(()=>prove(scope,'无效'));
  const bad=job();bad.development.task='../outside';
  assert.throws(()=>isolate(a,bad));
});

test('Agent 的提示词和 Skill 独立继承，关闭定制不污染下一步或模型',async t=>{
  const {mkdirSync}=await import('node:fs');
  const {prepareGithub}=await import('../steer-engine-management/development-work.mjs');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-defaults-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for(const key of ['base','other']){
    const path=join(root,'.agents','skills',key);
    mkdirSync(path,{recursive:true});
    writeFileSync(join(path,'SKILL.md'),key);
    writeFileSync(join(path,'ref.md'),'ref-'+key);
  }
  const agent={model:'gpt-6.3-astra',effort:'medium'};
  for(const [instruction,skill,wantPrompt,wantSkill] of [
    [null,null,'BASE','base'],['TASK','other','TASK','other'],['TASK',null,'TASK','base'],
    [null,'other','BASE','other'],['','', 'BASE',null],[null,null,'BASE','base']
  ]){
    const job={rule:{prompt:'BASE',skill:'base'},agent:{...agent},context:{events:[{id:'steer-23'}]},
      development:{task:randomUUID(),step:0,attempt:1,config:{instruction,skill}}};
    const scope=await prepareGithub(isolate(root,job),job);
    assert.equal(job.rule.skill,wantSkill);
    assert.equal(job.rule.prompt.split('\n')[0],wantPrompt);
    assert.equal(job.rule.prompt.includes(wantPrompt==='BASE'?'TASK':'BASE'),false);
    assert.deepEqual(job.agent,agent);
    if (wantSkill) {
      const path=job.rule.prompt.split('不可将路径').at(0).split('列入交付：').at(-1);
      assert.ok(path.startsWith(scope.cwd+'/'));
      assert.equal(readFileSync(path,'utf8'),wantSkill);
      assert.equal(readFileSync(join(path,'..','ref.md'),'utf8'),'ref-'+wantSkill);
    } else assert.equal(scope.skillHash,'');
  }
});

test('批准的经验仅叠加到当前 Skill 副本，保留引擎默认提示词和原始文件',async t=>{
  const {prepareGithub}=await import('../steer-engine-management/development-work.mjs');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-lesson-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'.agents','skills','test');
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'SKILL.md'),'原始约定');
  for (const skillAdvice of ['核对边界','']) {
    const job={rule:{prompt:'默认提示',skill:'test'},context:{events:[{id:'steer-32'}]},
      development:{task:randomUUID(),step:0,attempt:1,config:{},skillAdvice,rolePrompt:'测试工程师'}};
    const scope=await prepareGithub(isolate(root,job),job);
    assert.match(job.rule.prompt,/默认提示\n测试工程师/);
    const local=readFileSync(job.rule.prompt.split('列入交付：').at(-1),'utf8');
    assert.equal(local.includes('核对边界'),!!skillAdvice);
    assert.equal(scope.skillHash,createHash('sha256').update(local).digest('hex'));
    assert.equal(readFileSync(join(dir,'SKILL.md'),'utf8'),'原始约定');
  }
});
