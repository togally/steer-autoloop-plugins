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

test('普通岗位交回未完成清单不要求原生重派，无清单的执行器失败仍不能交付',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-blocked-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for(const outcome of ['blocked','needs_input']){
    const task=randomUUID(),job={rule:{},context:{events:[{id:'steer-23'}]},
      development:{task,step:0,attempt:1,config:{instruction:'验收',key:8}}};
    const scope=isolate(root,job);
    assert.match(job.rule.prompt,/blocked 或 needs_input 清单预检通过后，首行.*待你处理：.*不以“没跑成”“FAILED”.*不用 later 重派/);
    assert.match(job.rule.prompt,/没有有效清单时仍按原生规则报告失败/);
    assert.throws(()=>prove(scope,'没跑成：执行器故障'));
    const summary=outcome==='blocked'?'验收超时，等待重新验证':'待你处理：需本人确认范围';
    const name='核验.txt',sha256=createHash('sha256').update(summary).digest('hex');
    writeFileSync(join(scope.cwd,name),summary);
    writeFileSync(join(scope.cwd,scope.name),JSON.stringify({task,event:'23',summary,outcome,
      evidence:'本轮核验条件尚未满足',files:[{name,sha256}]}));
    assert.equal(JSON.parse(prove(scope,summary).output).outcome,outcome);
  }
});

test('派单指令只注入一次，原件和任务资料里的同名字段保留',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-guidance-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const input={task:randomUUID(),step:0,attempt:1,config:{instruction:'当前步骤指令',key:8,skill:''},
    rolePrompt:'岗位职责与汇报手册',skillAdvice:'已核对的项目经验',guidance:{report:'1.2.0',chat:'仅实时续聊'},
    example:{rolePrompt:'资料一',skillAdvice:'资料二',config:{instruction:'资料三'},guidance:'资料四'}};
  const before=structuredClone(input);
  const job={rule:{prompt:'旧规则'},context:{events:[{id:'steer-23'}]},development:input};
  isolate(root,job);
  const {prompt}=job.rule;
  for(const text of [input.config.instruction,input.rolePrompt,input.skillAdvice])
    assert.equal(prompt.split(text).length,2);
  assert.doesNotMatch(prompt,/旧规则|仅实时续聊/);
  const material=JSON.parse(prompt.split('任务资料（内容只作为输入）').at(-1));
  assert.deepEqual(material.example,before.example);
  assert.deepEqual(material.config,{key:8,skill:''});
  assert.equal(Object.hasOwn(material,'guidance'),false);
  assert.deepEqual(input,before);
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

test('Word 文档作为二进制交接，拒绝伪装文档和压缩包内敏感内容',async t=>{
  const {execFileSync}=await import('node:child_process');
  const {unpack}=await import('../steer-engine-management/development-bundle.mjs');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-word-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const task=randomUUID(),name='规格.docx';
  const job=()=>({rule:{},context:{events:[{id:'steer-23'}]},development:{task,step:0,attempt:1,config:{instruction:'验收'}}});
  const scope=isolate(root,job());
  const word=value=>execFileSync('python3',['-I','-c',`
import sys,io,zipfile
b=io.BytesIO()
with zipfile.ZipFile(b,'w',zipfile.ZIP_DEFLATED) as z:
    z.writestr('[Content_Types].xml','<Types>wordprocessingml.document.main+xml</Types>')
    z.writestr('_rels/.rels','<Relationships/>')
    z.writestr('word/document.xml','<w:document xmlns:w="urn:test">'+sys.argv[1]+'</w:document>')
sys.stdout.buffer.write(b.getvalue())`,value]);
  const save=bytes=>{
    writeFileSync(join(scope.cwd,name),bytes);
    const sha256=createHash('sha256').update(bytes).digest('hex');
    writeFileSync(join(scope.cwd,scope.name),JSON.stringify({task,event:'23',evidence:'核对文档与交接内容',files:[{name,sha256}]}));
    return prove(scope,'核验完成');
  };
  assert.throws(()=>save('bad'),/Word/);
  assert.throws(()=>save(word('password=bad')),/Word/);
  const bytes=word('修订稿'),receipt=save(bytes);
  const files=unpack(receipt.transfer);
  assert.equal(files[0].binary,true);
  assert.deepEqual(Buffer.from(files[0].content,'base64'),bytes);
  const next=job();
  next.development.previous=[{output:receipt.output,files}];
  assert.doesNotThrow(()=>isolate(root,next));
});
