import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {installPreflight} from '../steer-engine-management/development-preflight.mjs';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {isolate,prove} from '../steer-engine-management/development-work.mjs';
import {unpack} from '../steer-engine-management/development-bundle.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const filename='验证记录.txt';
const long='隔离样例已复核通过'.repeat(450)+'PASS '.repeat(370);
const short='本地复核样例，操作结果符合预期。';
const pairedLine='本地自测「手机同轮对照」运行两个用例，缺图禁交，补图可恢复。\n';

function fixture(t,evidence,{content=evidence,paired=false}={}){
  const base=realpathSync(mkdtempSync(join(tmpdir(),'steer-verify-')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const due=['筛选','翻页','刷新','重试'].map(title=>({id:randomUUID(),kind:'general',title,action:'核对样例并给出验证记录'}));
  const quality={version:1,kind:'general',due,targets:[]};
  if(paired)quality.pairedChecks=[{title:'手机同轮对照',step:21,live:true,pairedWith:'parent'}];
  const development={step:19,task:randomUUID(),attempt:1,handoff:{version:'1'},ledger:[],previous:[],
    authorizedAction:false,mode:'auto',config:{key:10,type:'rd.role.qa',stepType:'rd.verify',ask:false},
    githubDelivery:true,quality,branchPolicy:{skill:'@role/steer-branch-management',version:'1',heads:[['a'.repeat(40),'b'.repeat(40)]]},
    repositories:[{kind:'code',path:'team/app',branch:'main'}]};
  const scope=isolate(base,{development,rule:{},context:{events:[{id:'steer-301'}]}});
  scope.readSet={files:[],index:[]};
  scope.repos=[{kind:'code',prefix:'code/team/app'}];
  const {task,event,name,cwd}=scope;
  const items=due.map(({id,kind,title})=>({id,kind,title,status:'RESOLVED',evidence:title+'样例操作符合预期'}));
  const manifest={task,event,outcome:'completed',handoff:[],evidence,quality:{version:1,items},
    files:[{name:filename,sha256:hash(content)}]};
  // 原始核验依据本身合法，仅在加上交接、摘要和文件索引后才超出回执上限。
  const note=JSON.stringify({evidence,quality:manifest.quality});
  assert.ok(note.length<=7000&&Buffer.byteLength(note)<=15000);
  writeFileSync(join(cwd,name),JSON.stringify(manifest));
  writeFileSync(join(cwd,filename),content);
  return {manifest,scope,run:()=>prove(scope,'已完成本轮核验')};
}

test('普通 GitHub 自测超出回执预算时保留质量记录，凭首份 txt 文件名和摘要取回完整原件',t=>{
  assert.equal(long.length,5900);
  assert.equal(Buffer.byteLength(long),14000);
  const {manifest,run}=fixture(t,long);
  const proof=run();
  assert.ok(proof?.transfer,'须生成可取回的分片');
  assert.ok(proof.output.length<=7000&&Buffer.byteLength(proof.output)<=15000);
  assert.equal(proof.hash,hash(proof.output));
  const body=JSON.parse(proof.output);
  const original=JSON.stringify({...body,evidence:long});
  assert.ok(original.length>7000||Buffer.byteLength(original)>15000);
  assert.deepEqual(body.quality,manifest.quality);
  assert.deepEqual(body.files,manifest.files);
  assert.ok(body.evidence.includes(filename)&&body.evidence.includes(hash(long)));
  assert.deepEqual(body.bundle,{id:proof.transfer.id,parts:proof.transfer.parts,event:manifest.event,count:1});
  assert.deepEqual(unpack(proof.transfer),[{...manifest.files[0],content:long,binary:false}]);
});

test('短文回执保留原文',t=>{
  const {run,manifest}=fixture(t,short);
  const body=JSON.parse(run().output);
  assert.equal(body.evidence,short);
  assert.deepEqual(body.quality,manifest.quality);
});

for(const [label,build] of [
  ['首份 txt 仅末尾不同',text=>[text,{content:text.slice(0,-1)+'!'}]],
  ['结构化 JSON',text=>[JSON.stringify({detail:text})]],
  ['关联自测',text=>[pairedLine+text,{paired:true}]]
]){
  test(label+'时不可缩减超限证据',t=>{
    const [evidence,options]=build(short);
    assert.equal(JSON.parse(fixture(t,evidence,options).run().output).evidence,evidence);
    const {run}=fixture(t,...build(long));
    const proof=run();
    assert.ok(proof===undefined,'不可用文件引用替换本轮必须原样保留的依据');
  });
}

test('工作区预检计算完整回执预算，提示修正不同文和关联自测，同文普通核验可复用',t=>{
  const check=({scope})=>{
    installPreflight(scope);
    return spawnSync(process.execPath,['.steer-check.mjs'],{encoding:'utf8',cwd:scope.cwd});
  };
  const same=check(fixture(t,long));
  assert.equal(same.status,0,same.stderr);
  for(const item of [fixture(t,long,{content:long+'\n'}),fixture(t,pairedLine+long,{paired:true})]){
    const p=check(item);
    assert.equal(p.status,1);
    assert.match(p.stderr,/回执过长/);
  }
});

test('含敏感字段的附件不能借由引用发送',t=>{
  const item=fixture(t,'secret=sample '+long);
  assert.throws(item.run,/疑似凭据/);
});
