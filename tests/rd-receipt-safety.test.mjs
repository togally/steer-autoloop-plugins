import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {installPreflight,receiptIssue,receiptSafetyIssue,textReference} from '../steer-engine-management/development-preflight.mjs';

const hash=v=>createHash('sha256').update(v).digest('hex');
const clean='已验证请求身份，拒绝缺失认证信息的请求。';
const bad='已验证 Bearer 示例，合成标记 SYNTHETIC。';
const limit='交付回执过长，请缩短摘要或拆分任务';

function checkSafety(message,location){
  assert.match(message,location);
  assert.match(message,/疑似凭据或私有路径/);
  assert.match(message,/通用名称/);
  assert.doesNotMatch(message,/过长|Bearer|SYNTHETIC|secret|Users|PRIVATE KEY|password|api_key/i);
}

function workspace(t,quality=false){
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'steer-receipt-safety-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const name='steer-result-19-1.json',task=randomUUID(),event='301',file='自测记录.txt';
  const input=quality?{step:19,githubDelivery:true,handoff:{version:'1'},config:{key:10,type:'rd.verify'},
    quality:{version:1,kind:'general',due:[],targets:[]}}:{};
  installPreflight({cwd,name,event,task,input});
  const files=[{name:file,sha256:hash(clean)}];
  writeFileSync(join(cwd,file),clean);
  return updates=>{
    const manifest={task,event,files,evidence:clean,summary:'已完成核验',outcome:'completed',
      ...(quality&&{quality:{version:1,items:[]}}),...updates};
    writeFileSync(join(cwd,name),JSON.stringify(manifest));
    return spawnSync(process.execPath,['.steer-check.mjs'],{cwd,encoding:'utf8'});
  };
}

test('预检和最终回执均明确指出命中字段，通用认证头示例也须改成安全描述',t=>{
  const run=workspace(t);
  for(const [field,packet] of [
    [/summary/,{summary:'合成路径 /Users/SYNTHETIC'}],
    [/evidence/,{evidence:bad}],
    [/evidence/,{evidence:'Bearer '}],
    [/evidence/,{evidence:JSON.stringify({detail:'api_key=SYNTHETIC'})}],
    [/quality/,{quality:{version:1,items:[{evidence:'password: SYNTHETIC'}]}}],
    [/resolution/,{resolution:{open:['PRIVATE KEY SYNTHETIC']}}],
    [/files.*第 17 项文件名/,{files:[...Array.from({length:16},(_,n)=>({name:n+'.txt'})),{name:'Bearer SYNTHETIC.txt'}]}]
  ]){
    const p=run(packet);
    assert.equal(p.status,1);
    assert.equal(p.stdout,'');
    checkSafety(p.stderr,field);
    checkSafety(receiptSafetyIssue(packet),field);
    checkSafety(receiptIssue(JSON.stringify(packet)),field);
  }
  assert.equal(run({}).status,0);
});

test('普通自测先检查原 evidence，超限或文件引用不能掩盖敏感字段',t=>{
  const run=workspace(t,true);
  const evidence=bad+'甲'.repeat(5200);
  const file={name:'原件.txt',sha256:hash(evidence)};
  assert.equal(textReference(true,evidence,file),undefined);
  const p=run({evidence,files:[file]});
  assert.equal(p.status,1);
  checkSafety(p.stderr,/evidence/);
  checkSafety(receiptIssue(JSON.stringify({evidence})),/evidence/);
  assert.match(run({evidence:'甲'.repeat(5200)}).stderr,/过长/);
});

test('最终交接记录、转义空白和附加字段均拦截，正文仍由独立文件安全检查负责',()=>{
  checkSafety(receiptIssue(JSON.stringify({handoff:{resolution:{basis:'Bearer\tSYNTHETIC'}}})),/handoff\.resolution/);
  checkSafety(receiptIssue(JSON.stringify({checks:{summary:bad}})),/交付回执/);
  const packet={files:[{name:'code/team/api/Check.java',content:'secret == null'}]};
  assert.equal(receiptSafetyIssue(packet),undefined);
  checkSafety(receiptIssue(JSON.stringify(packet)),/交付回执/);
  assert.equal(receiptIssue(JSON.stringify({summary:clean,evidence:clean,files:[{name:'自测.txt',sha256:hash(clean)}]})),undefined);
});

test('仅真正超出 7000 字符或 15000 字节才提示过长，等于上限允许交付',()=>{
  for(const [unit,max] of [['x',7000],['甲',15000]]){
    const fixed=Buffer.byteLength('{"evidence":""}');
    const count=Math.floor((max-fixed)/Buffer.byteLength(unit));
    const text=unit.repeat(count)+'x'.repeat(max-fixed-count*Buffer.byteLength(unit));
    assert.equal(receiptIssue(JSON.stringify({evidence:text})),undefined);
    assert.equal(receiptIssue(JSON.stringify({evidence:text+'x'})),limit);
  }
});
