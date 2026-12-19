import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deliver,isolate,prepareGithub,prove} from '../steer-engine-management/development-work.mjs';
import {installPreflight} from '../steer-engine-management/development-preflight.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const check=cwd=>spawnSync(process.execPath,['.steer-check.mjs'],{cwd,encoding:'utf8'});
function fixture(t,key=54){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-review-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const task=randomUUID();
  const job={development:{task,step:9,attempt:5,analysis:true,authorizedAction:false,
    config:{key,stepType:key===8?'rd.develop':'rd.design',type:'rd.role',instruction:'答疑'},
    material:'当前审批原型',review:{mode:'ask',userInquiry:true,items:['演示文件用于什么？']}},
    context:{events:[{id:'steer-201'}]},rule:{skill:'缺少的业务手册'}};
  return {root,job,task};
}

test('原型、需求与开发答疑不检出项目，不预检环境、不接续草稿、不推送或修改原台账',async t=>{
  for(const key of [4,8,54]){
    const {root,job,task}=fixture(t,key);
    job.rule.prompt='原岗位交付指令';
    job.development.config.instruction='答疑专用手册';
    mkdirSync(join(root,'.git'));
    const record=join(root,'.steer-tasks',task,'record','doc');
    mkdirSync(record,{recursive:true});
    writeFileSync(join(record,'progress.xml'),'旧记录');
    const scope=await prepareGithub({...isolate(root,job),home:root,draftWorker:{}},job);
    assert.match(scope.cwd,/\.steer-discussions\/201\/answer-/);
    assert.equal(scope.cwd,job.rule.cwd);
    assert.equal(job.rule.skill,null);
    assert.match(job.rule.prompt,/当前审批原型/);
    assert.match(job.rule.prompt,/独立的只读答疑/);
    assert.equal(job.rule.prompt.split('答疑专用手册').length,2);
    assert.doesNotMatch(job.rule.prompt,/原岗位交付指令|核对已检出项目|缺必需手册|交接索引|resolution\.open|按 gate 报告/);
    assert.match(job.rule.prompt,/steer-answer\.txt.*禁止声明已修改/);
    assert.match(job.rule.prompt,/node \.steer-check\.mjs/);
    assert.equal(scope.repos,undefined);
    assert.equal(scope.verification,undefined);
    assert.deepEqual(readdirSync(scope.cwd),['.steer-check.mjs']);
    assert.equal(existsSync(join(root,'steer-node','work-drafts')),false);
    const name='steer-answer.txt',answer='离线演示文件，不会增加产品页面。';
    const data={event:scope.event,task,outcome:'completed',summary:answer,
      files:[{name,sha256:hash(answer)}]};
    const write=status=>{
      data.evidence=JSON.stringify({detail:'已核对本轮说明',answers:[{id:1,status,reply:answer}]});
      writeFileSync(join(scope.cwd,scope.name),JSON.stringify(data));
    };
    writeFileSync(join(scope.cwd,name),answer);
    write('已修改');
    assert.match(check(scope.cwd).stderr,/不能标为已修改/);
    assert.throws(()=>prove(scope,answer),/不能标为已修改/);
    data.files[0].name='原型.html';write('已答复');
    assert.throws(()=>prove(scope,answer),/steer-answer.txt/);
    data.files[0].name=name;write('已答复');
    assert.equal(check(scope.cwd).status,0);
    await assert.rejects(deliver(scope,answer),/不接受项目交付/);
    const reply=JSON.parse(prove(scope,answer).output);
    assert.equal(reply.files[0].name,name);
    assert.equal(reply.github,undefined);
    assert.equal(reply.checks,undefined);
    assert.equal(readFileSync(join(record,'progress.xml'),'utf8'),'旧记录');
  }
});

test('只读答疑不接收仓库、授权或原步骤工作标记',t=>{
  const {root,job}=fixture(t);
  for(const patch of [{analysis:false},{authorizedAction:true},{githubDelivery:true},{workDraft:{}},{repair:{}},
    {branchPolicy:{}},{previous:[]},{quality:{}},{handoff:{}},{migration:{}},{review:{userInquiry:true,mode:'revise'}}])
    assert.throws(()=>isolate(root,{...job,development:{...job.development,...patch}}),/只读答疑/);
  assert.deepEqual(readdirSync(root),[]);
});

test('直接重试继续交付，原型定稿预检和最终核验均要求列出 HTML，受阻仍可交文本说明',async t=>{
  const {root,job,task}=fixture(t);
  const input=job.development;
  delete input.analysis;delete input.review;
  input.retryStep=true;input.feedback='这个文件是什么意思？';
  input.config.skill='';
  const scope=await prepareGithub(isolate(root,job),job);
  assert.match(job.rule.prompt,/不要再次只交答复/);
  assert.match(job.rule.prompt,/未改动的原型也要列出并复测/);
  const prefix='docs/example/spec';
  scope.repos=[{prefix,kind:'docs'}];
  installPreflight(scope);
  const body='说明',name='说明.txt';
  const manifest={event:scope.event,task,summary:body,outcome:'completed',evidence:'仅解释离线文件的用途',
    files:[{name,sha256:hash(body)}]};
  const save=()=>writeFileSync(join(scope.cwd,scope.name),JSON.stringify(manifest));
  writeFileSync(join(scope.cwd,name),body);save();
  assert.match(check(scope.cwd).stderr,/请把定稿/);
  assert.throws(()=>prove(scope,body),/请把定稿/);
  manifest.outcome='blocked';save();
  assert.equal(check(scope.cwd).status,0);
  assert.equal(JSON.parse(prove(scope,body).output).outcome,'blocked');
  const html='<p>沿用上轮</p>';
  mkdirSync(join(scope.cwd,prefix),{recursive:true});
  const file=prefix+'/定稿.html';
  writeFileSync(join(scope.cwd,file),html);
  manifest.files.push({name:file,sha256:hash(html)});
  manifest.outcome='completed';save();
  assert.equal(check(scope.cwd).status,0);
  assert.equal(JSON.parse(prove(scope,body).output).files.length,2);
});
