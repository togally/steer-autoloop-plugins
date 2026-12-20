import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {checkpointKind,checkpointIssue,installPreflight,verifyText} from '../steer-engine-management/development-preflight.mjs';
import {isolate,prove} from '../steer-engine-management/development-work.mjs';
import {unpack} from '../steer-engine-management/development-bundle.mjs';

const architecture={kind:'ARCHITECTURE',recommendation:'应用与网页独立打包',repositories:'建议独立仓库并复用原服务',
  environment:'测试设备及推送配置',delivery:'签名后分发给测试人员',decision:'KEEP'};
const question='是否采用独立仓库？建议将移动端的签名和发布流程分开。';
const delivery={kind:'DELIVERY',entry:'仓库首页打开版本目录',verified:'检出后逐条打开本版文章，所有链接均可达',
  remaining:'等待本人验收',readiness:'VERIFIED'};
const live={id:randomUUID(),kind:'general',live:true,title:'设备推送',action:'在设备打开工作台验证推送'};
const open={id:live.id,kind:live.kind,status:'OPEN',title:live.title,evidence:'真机测试未取得授权',suggestion:'用已登记的设备验证提醒'};
const manual={...delivery,entry:'测试设备登录页',verified:'已在本地验证消息读回和过期检查',remaining:'真机推送待验证',readiness:'MANUAL'};
const stamp=(checkpoint,gate={question:'',blockers:[]})=>JSON.stringify({detail:'本步记录保留原结构',gate,checkpoint});

function fixture(t,checkpoint,{due=[],key=12}={}){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'steer-checkpoint-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const review=checkpoint==='ARCHITECTURE';
  const config=review?{key:55,type:'rd.review'}:{key,type:'rd.role.qa',stepType:'rd.verify'};
  const development={step:8,task:randomUUID(),attempt:1,config,checkpoint,githubDelivery:true,
    previous:[],ledger:[],handoff:{version:'1'},...(review?{}:{quality:{version:1,kind:'general',due,targets:[]}})};
  const scope=isolate(dir,{development,context:{events:[{id:'steer-23'}]},rule:{}});
  if(due.length){
    development.mode='auto';
    development.authorizedAction=false;
    development.branchPolicy={skill:'@role/steer-branch-integration'};
    scope.draftWorker={};
  }
  scope.readSet={index:[],files:[]};
  scope.repos=[{kind:'code',prefix:'code/team/module'}];
  installPreflight(scope);
  const {event,task,cwd,name}=scope;
  function save(evidence,{outcome='completed',items=[],content='本轮验证记录',filename='验证记录.txt'}={}){
    const sha256=createHash('sha256').update(content).digest('hex');
    writeFileSync(join(cwd,filename),content);
    writeFileSync(join(cwd,name),JSON.stringify({task,event,outcome,evidence,handoff:[],
      ...(review?{}:{quality:{version:1,items}}),files:[{name:filename,sha256}]}));
  }
  function check(error){
    const pre=spawnSync(process.execPath,['.steer-check.mjs'],{cwd,encoding:'utf8'});
    const run=()=>prove(scope,'本轮核验记录');
    assert.equal(pre.status,error?1:0,pre.stderr);
    if(error){
      assert.match(pre.stderr,error);
      assert.throws(run,error);
    }else return run();
  }
  return {save,check,development,scope};
}

test('技术评审漏填建议、未写待决定问题，均在本轮预检和归档前拦截',t=>{
  const {save,check}=fixture(t,'ARCHITECTURE');
  save(stamp());
  check(/补齐本轮 checkpoint/);
  const plan={...architecture,decision:'DECIDE'};
  save(stamp(plan));
  check(/gate.question/);
  const evidence=stamp(plan,{question,blockers:[]});
  save(evidence);
  assert.equal(JSON.parse(check().output).evidence,evidence);
});

test('技术评审退回保留原问题，旧单无核对点也能照常交付',t=>{
  const {save,check}=fixture(t,'ARCHITECTURE');
  save(stamp(undefined,{question:'',blockers:['未说明测试环境准备方法'],ownerKey:5}));
  assert.ok(check());
  const old=fixture(t,undefined);
  old.save('保留本轮核验的普通说明。');
  assert.ok(old.check());
});

test('阶段绑定、单行字段长度、未声明字段与旧受阻说明',()=>{
  for(const [checkpoint,key] of [['DELIVERY',10],['ARCHITECTURE',12],['OTHER',55]]){
    assert.throws(()=>checkpointKind({config:{key,type:'rd.verify'},checkpoint}),/核对须对应/);
  }
  const issue=(checkpoint,outcome='completed')=>checkpointIssue('ARCHITECTURE',{outcome,evidence:stamp(checkpoint)});
  assert.equal(issue(architecture),undefined);
  assert.equal(issue({...architecture,recommendation:'测'.repeat(120)}),undefined);
  for(const value of [null,{},[],{...architecture,other:'不应有的字段'},{...architecture,decision:'NEW'},
    ...['少一字',' 空白开头','尾部空白 ','多行\n计划','多行\u2028计划','测'.repeat(121),42].map(repositories=>({...architecture,repositories}))]){
    assert.ok(issue(value));
    assert.ok(issue(value,'blocked'));
  }
  for(const outcome of ['blocked','needs_input']){
    assert.equal(checkpointIssue('DELIVERY',{outcome,evidence:'暂时无法完成本轮核验'}),undefined);
    assert.equal(checkpointIssue('DELIVERY',{outcome,evidence:stamp({...delivery,readiness:'BLOCKED'})}),undefined);
    assert.ok(checkpointIssue('DELIVERY',{outcome,evidence:stamp(delivery)}));
  }
});

test('回归实测原文绑定首件，分片后保留核对结构，模拟声明不能代替实测',t=>{
  const {save,check,development}=fixture(t,'DELIVERY',{key:14});
  assert.equal(verifyText(development),false);
  save(stamp(delivery));
  check(/逐字保留/);
  const verified='仅通过模拟登录流程';
  save(stamp({...delivery,verified}),{content:verified});
  check(/不能作为 VERIFIED/);
  const content=delivery.verified+'\n'+'测试结果\n'.repeat(2600);
  const evidence=stamp(delivery);
  save(evidence,{content,filename:'核对.md'});
  const proof=check();
  assert.equal(JSON.parse(proof.output).evidence,evidence);
  assert.equal(unpack(proof.transfer)[0].content,content);
});

test('实现缺口不能进入人工验收，待实测原编号仍为 OPEN',t=>{
  const {save,check}=fixture(t,'DELIVERY',{due:[live]});
  const options={content:manual.verified,outcome:'blocked',items:[open]};
  save(stamp({...manual,remaining:'登录尚未接通'}),options);
  check(/入口或核心功能/);
  save(stamp(manual),{...options,items:[]});
  check(/保留原实测编号/);
  save(stamp(manual),{...options,items:[open,{...open,id:undefined,title:'新增实现缺口'}]});
  check(/保留原实测编号/);
  save(stamp(manual),options);
  const result=JSON.parse(check().output);
  assert.equal(result.outcome,'blocked');
  assert.deepEqual(result.quality.items,[open]);
  for(const field of ['entry','verified','remaining']){
    const item={...delivery,[field]:'正式环境入口不可用'};
    assert.ok(checkpointIssue('DELIVERY',{outcome:'completed',evidence:stamp(item)},null,'记录.txt',item.verified));
  }
});

test('清单文字即便符合 VERIFIED 格式，缺本轮独立实测回执也不能归档结案',t=>{
  const {save,scope}=fixture(t,'DELIVERY',{due:[live]});
  const items=[{kind:'general',title:live.title,id:live.id,status:'RESOLVED',
    verification:'INTEGRATION',evidence:'授权设备接收提醒并成功回读原消息'}];
  const verified=items[0].evidence;
  save(stamp({...delivery,entry:'设备消息列表',verified}),{items,content:verified});
  const pre=spawnSync(process.execPath,['.steer-check.mjs'],{cwd:scope.cwd,encoding:'utf8'});
  assert.equal(pre.status,0,pre.stderr);
  assert.throws(()=>prove(scope,'本轮核验记录'),/缺少本版有效的独立实测回执/);
});
