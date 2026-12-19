import test from 'node:test';
import assert from 'node:assert/strict';
import {qualityRules,qualityIssue,phaseFileIssue} from '../steer-engine-management/development-preflight.mjs';

const child={title:'手机同轮对照',step:21,live:true,pairedWith:'parent'};
const request=key=>({config:{key,type:'rd.verify'},step:key===10?19:21,githubDelivery:true,handoff:{},
  quality:{version:1,kind:'general',due:[],targets:[]}});
const body=evidence=>({outcome:'completed',evidence,quality:{version:1,items:[]}});
test('关联自测提示逐条附上结果，缺失、错标题、重复及首份不一致在本轮纠正',()=>{
  const input=request(10);
  input.quality.pairedChecks=[child];
  const rules=qualityRules(input),record='本地自测「手机同轮对照」运行两个用例，缺图禁交，补图可恢复。';
  assert.doesNotMatch(JSON.stringify(rules),/手机同轮/);
  const check=(value,name='note.txt',content=value)=>phaseFileIssue(body(value),rules,name,content);
  assert.equal(check(record),undefined);
  assert.ok(check(record,'note.txt',record+'\n'));
  assert.ok(check(record,'note.md'));
  assert.ok(check(record.replace('手机','网页')));
  assert.ok(check(record+'\n'+record));
  assert.equal(phaseFileIssue({...body('受阻'),outcome:'blocked'},rules,'note.md','受阻'),undefined);
  input.step=21;
  assert.throws(()=>qualityRules(input),/岗位/);
});

test('同轮验收需要两个标题和独立观察，普通项和受阻项不套用联调格式',()=>{
  const input=request(12);
  const title='网页回查';
  input.quality.due=[{title,id:'parent',live:true,kind:'general',action:'核对原件',pairedCheck:child}];
  const rules=qualityRules(input);
  const text='实测「网页回查」测试管理台｜旧提醒只读，仍显示原轮意见；实测「手机同轮对照」测试设备｜新版收到唯一接手记录，缺图时禁止提交';
  const check=e=>{
    const packet=body('核验完成，详细证据已在正文分别列出');
    packet.quality.items.push({id:'parent',title,status:'RESOLVED',kind:'general',verification:'INTEGRATION',evidence:e});
    return qualityIssue(packet,rules)||phaseFileIssue(packet,rules,'note.md',e);
  };
  assert.equal(check(text),undefined);
  assert.ok(check(text.replace('手机','平板')));
  assert.ok(check(text.replace('｜','')));
  assert.ok(check(text.replace(/新版.*/,'旧提醒只读，仍显示原轮意见')));
  input.quality.due[0].id='other';
  assert.throws(()=>qualityRules(input),/岗位/);
});
