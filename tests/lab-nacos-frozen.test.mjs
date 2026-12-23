import {privateDir} from '../steer-engine-management/lab/private-directory.mjs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {loadCatalog} from '../steer-engine-management/lab/nacos.mjs';
import {stageSkill} from '../steer-engine-management/lab/stage-skill.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');

test('离线演示必须显式固定文件摘要，只取研发任务实际收到的岗位及手册，保持独立只读',async t=>{
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'Steer 冻结目录 ')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const cacheDir=join(base,'private');
  privateDir(cacheDir);
  const file=join(cacheDir,'rd-snapshot.json');
  const example={
    format:'steer-rd-frozen-v1',revision:'abc123def456',
    manifest:{roles:[
      {name:'架构师',prompt:'arch',skills:['guide']},
      {name:'经验优化专家',prompt:'learn',skills:['guide']},
      {name:'邮件处理',prompt:'steer-mail-role',skills:['mail']}
    ],skills:{guide:'指导',mail:'邮件'},sources:{guide:'another'},analysis:'analysis'},
    prompts:{arch:{version:'6',prompt:'架构职责'},learn:{version:'1',prompt:'学习职责'}},
    manuals:{another:{version:'sha256:'+sha('正文'),body:'正文'}},
    observations:{架构师:2,经验优化专家:1}
  };
  const write=value=>{
    const data=JSON.stringify(value);
    writeFileSync(file,data,{mode:0o600});
    return sha(data);
  };
  const read=pin=>loadCatalog({cacheDir,env:{STEER_LAB_RD_SNAPSHOT_SHA256:pin}});
  const pin=write(example);
  await assert.rejects(loadCatalog({cacheDir,env:{},refresh:false}),/Nacos/);
  await assert.rejects(read(''),/离线/);
  await assert.rejects(read('a'.repeat(64)),/离线/);
  const c=await read(pin);
  assert.equal(c.source,'rd-snapshot');
  assert.equal(c.revision,example.revision);
  assert.match(c.warning,/历史任务/);
  assert.equal(c.analysis,null);
  assert.equal(c.review,null);
  assert.equal(c.roles[0].promptVersion,'rd-6');
  assert.equal(c.roles[0].skills[0].version,example.manuals.another.version);
  assert.equal(c.roles[1].skills[0].body,'正文');
  assert.deepEqual(c.roles.map(r=>r.name),['架构师','经验优化专家']);
  assert.deepEqual(c.skills.map(s=>s.name),['guide']);
  assert.deepEqual(readdirSync(cacheDir),['rd-snapshot.json']);
  assert.equal(sha(readFileSync(file)),pin);
  const manual=join(cacheDir,'SKILL.md'),out=join(cacheDir,'candidate');
  writeFileSync(manual,'---\nname: unknown\n---\n未绑定');
  await assert.rejects(stageSkill(cacheDir,pin,manual,out),/未绑定/);
  writeFileSync(manual,'---\nname: guide\n---\n候选约定');
  const staged=await stageSkill(cacheDir,pin,manual,out);
  assert.equal(sha(readFileSync(file)),pin);
  assert.equal(staged.candidateOf,c.revision);
  const check=fingerprint=>loadCatalog({cacheDir:out,env:{STEER_LAB_RD_SNAPSHOT_SHA256:fingerprint}});
  const candidate=await check(staged.fingerprint);
  assert.equal(candidate.source,'skill-candidate');
  assert.equal(candidate.roles[0].skills[0].body,'候选约定');
  assert.equal(c.roles[0].skills[0].body,'正文');
  await assert.rejects(stageSkill(cacheDir,pin,manual,out),/EEXIST/);
  await assert.rejects(check(pin),/离线/);
  const changed=join(out,'rd-snapshot.json');
  writeFileSync(changed,readFileSync(changed,'utf8').replace(staged.revision,c.revision));
  await assert.rejects(check(sha(readFileSync(changed))),/离线/);
  for(const change of [s=>delete s.prompts.learn,s=>s.observations.架构师=0,s=>s.prompts.learn.version='1.0.0',
    s=>s.manuals.another.body='错版',s=>delete s.manuals.another,s=>s.revision='无效',
    s=>s.manifest.roles.shift(),s=>s.prompts.mail={version:'3',prompt:'无关'}]){
    const edited=structuredClone(example);change(edited);
    const changed=write(edited);
    await assert.rejects(read(pin),/离线/);
    await assert.rejects(read(changed),/离线/);
  }
});
