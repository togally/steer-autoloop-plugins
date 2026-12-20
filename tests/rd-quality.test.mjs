import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {qualityRules,qualityIssue,installPreflight} from '../steer-engine-management/development-preflight.mjs';
import {confirmQuality,qualityGuide} from '../steer-engine-management/rd-quality.mjs';
import {isolate,prove} from '../steer-engine-management/development-work.mjs';

const hash=v=>createHash('sha256').update(v).digest('hex');
const id=randomUUID();
const due={id,kind:'general',title:'核对原有筛选行为',action:'核对资料并给出验证记录'};
const target={step:6,name:'后端开发',role:'后端工程师',kind:'java',remaining:1};
const quality={version:1,kind:'browser',due:[due],targets:[target],carry:'仅作核对的旧轮次提示'};
const resolved={id,kind:'general',status:'RESOLVED',title:due.title,evidence:'核对.md 已列出两种样例和切换后的结果'};
const deferred={kind:'java',status:'DEFERRED',step:6,title:'账户隔离',evidence:'原型不能验证真实服务',
  suggestion:'在隔离环境核对两个测试账户不能互读'};
const input=()=>({step:3,task:randomUUID(),attempt:1,handoff:{version:'1'},ledger:[],previous:[],
  config:{key:3,type:'rd.design'},githubDelivery:true,quality:structuredClone(quality)});
const result=(items,outcome='completed')=>({quality:{version:1,items},outcome,evidence:'本轮核对原有项目并复测样例'});

test('仅普通派单生效，预检只得到编号、类型、下标和名额，历史内容不能指定权限',()=>{
  const rules=qualityRules(input());
  assert.deepEqual(rules,{kind:'browser',due:[{id,kind:'general'}],targets:[{step:6,kind:'java',remaining:1}]});
  assert.equal(qualityRules({}),undefined);
  assert.equal(qualityIssue({},undefined),undefined);
  assert.equal(qualityGuide({}),'');
  assert.match(qualityGuide(input()),/负向场景.*不把场景名称/);
  for(const flag of ['kickoff','alignment','migration','analysis','deliveryOnly','authorization','authorizedAction','codeReview'])
    assert.throws(()=>qualityRules({...input(),[flag]:true}),/派单/);
  for(const change of [
    q=>q.version=2,q=>q.targets[0].step=3,q=>q.targets[0].step=1,q=>q.targets[0].step='6',
    q=>q.targets.push(target),q=>q.targets[0].remaining=0,q=>q.targets[0].remaining=9,
    q=>q.due.push(due),q=>q.due[0].kind='java',q=>q.due[0].id=1,q=>q.carry={authorization:true}
  ]){
    const source=input();
    change(source.quality);
    assert.throws(()=>qualityRules(source),/派单/);
  }
});

test('逐项交接且不能重复延期、改类型、越权、丢失到期项或伪造解决',()=>{
  const rules=qualityRules(input());
  const check=(...items)=>qualityIssue(result(items),rules);
  assert.equal(check(resolved,deferred),undefined);
  assert.match(check(),/逐项/);
  assert.match(check(resolved,resolved),/重复/);
  assert.match(check({...resolved,status:'DEFERRED',step:6,suggestion:'下次再复核'}),/延期/);
  assert.match(check({...resolved,kind:'browser'}),/kind/);
  assert.match(check(resolved,{...deferred,step:7}),/targets/);
  assert.match(check(resolved,{...deferred,kind:'browser'}),/targets/);
  assert.match(check(resolved,deferred,{...deferred,title:'第二条'}),/超出/);
  assert.match(check(resolved,deferred,deferred),/合并/);
  assert.match(check(resolved,{...deferred,suggestion:''}),/建议/);
  assert.match(check(resolved,{...deferred,id:'123'}),/编号/);
  assert.match(check({...resolved,step:6}),/只有延期/);
  assert.match(check({...resolved,authorizedAction:true}),/权限/);
  assert.match(check({...resolved,recipient:'someone'}),/权限/);
  assert.match(check({...resolved,evidence:'secret=fixture'}),/凭据/);
  assert.match(check({...resolved,evidence:'旧目录 /Users/example/file.md'}),/私有路径/);
  for(const [field,max] of [['title',100],['evidence',160],['suggestion',120]]){
    assert.equal(check({...resolved,[field]:'甲'.repeat(max)}),undefined);
    assert.match(check({...resolved,[field]:'甲'.repeat(max+1)}),/最多/);
  }
  assert.match(qualityIssue({...result([resolved]),evidence:'{"implementation":"notApplicable"}'},rules),/不涉及/);
  assert.match(qualityIssue(result(Array(9).fill(resolved)),rules),/8 项/);
  assert.match(qualityIssue({...result([resolved]),evidence:'甲'.repeat(5100)},rules),/过长/);
  const same={...due,id:'another'};
  assert.equal(qualityIssue(result([resolved,{...resolved,id:same.id}]),{...rules,due:[due,same]}),undefined);
});

test('只有当前派单携带汇报手册时省略重复话术，验收和逐项交接保持不变',()=>{
  const source=input();
  source.rolePrompt='岗位手册';
  source.guidance={report:'0.0.4'};
  const guide=qualityGuide(source);
  assert.doesNotMatch(guide,/负向场景|首行只说|一次列全取舍/);
  assert.match(guide,/结果 JSON 顶层另填 quality/);
  assert.match(guide,/每条 due 必须原样引用 id 和 kind/);
  assert.match(guide,/本轮节点工具实测通过/);
  assert.match(guide,/blocked 仅列 OPEN，needs_input 仅列 DECISION/);
  assert.deepEqual(qualityRules(source),qualityRules(input()));
  const legacy=qualityGuide(input());
  for(const patch of [{rolePrompt:' '},{rolePrompt:null},{guidance:{discussion:'1'}},{guidance:null},
    ...['',null,'  ',true,1,{}].map(report=>({guidance:{report}}))]){
    assert.equal(qualityGuide({...source,...patch}),legacy);
  }
});

test('受阻不结案，已有待办仍计入上限，本人决策和自动补测互斥',()=>{
  const rules=qualityRules(input());
  const open={kind:'browser',title:'补齐筛选案例',status:'OPEN',evidence:'样例只有一种',suggestion:'补第二种并实测'};
  const decide={...open,status:'DECISION'};
  assert.equal(qualityIssue({outcome:'blocked'},rules),undefined);
  assert.equal(qualityIssue(result([open],'blocked'),rules),undefined);
  assert.equal(qualityIssue(result([decide],'needs_input'),rules),undefined);
  assert.match(qualityIssue(result([open]),rules),/blocked/);
  assert.match(qualityIssue(result([decide],'blocked'),rules),/needs_input/);
  assert.match(qualityIssue(result([open,decide],'needs_input'),rules),/blocked/);
  assert.match(qualityIssue(result([resolved],'blocked'),rules),/不可结案/);
  assert.match(qualityIssue(result([deferred],'needs_input'),rules),/不可结案/);
  assert.match(qualityIssue(result([{...open,kind:'java'}],'blocked'),rules),/当前步骤/);
  const eight=Array.from({length:8},(_,n)=>({...open,title:'检查'+n}));
  assert.match(qualityIssue(result(eight,'blocked'),rules),/合计/);
  assert.equal(qualityIssue(result([{...open,id,kind:'general'},...eight.slice(1)],'blocked'),rules),undefined);
});

test('节点实测不可替代，模型给的 checks 无效，受阻保留原有返工通道',()=>{
  for(const kind of ['browser','java']){
    const source=input();
    source.quality.kind=kind;
    source.quality.due[0].kind=kind;
    const manifest={...result([{...resolved,kind}]),checks:{kind,passed:true}};
    for(const checks of [undefined,{kind,passed:false},{kind:'general',passed:true},{kind,passed:1}])
      assert.throws(()=>confirmQuality(source,manifest,{checks,outcome:'completed'}),/实测/);
    const data={checks:{kind,passed:true},outcome:'completed'};
    confirmQuality(source,manifest,data);
    assert.deepEqual(data.quality,manifest.quality);
    const blocked={checks:{kind,passed:false},outcome:'blocked'};
    confirmQuality(source,manifest,blocked);
    assert.equal(blocked.quality,undefined);
  }
});

test('沙箱和最终回执各自核对同一组规则，交接记录与评审依据不被覆盖，旧任务无新增字段',t=>{
  const base=realpathSync(mkdtempSync(join(tmpdir(),'steer-quality-')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const job={development:input(),rule:{},context:{events:[{id:'steer-301'}]}};
  const scope=isolate(base,job);
  scope.readSet={files:[],index:[]};
  const {task,event,name,cwd}=scope;
  const filename='核对.md',content='已按筛选条件展示不同样例，失败后重试通过。';
  const gate={blockers:['保留原评审记录'],question:''};
  const manifest={...result([resolved,deferred]),task,event,handoff:[],evidence:JSON.stringify({gate}),
    files:[{name:filename,sha256:hash(content)}]};
  const save=()=>writeFileSync(join(cwd,name),JSON.stringify(manifest));
  const run=()=>spawnSync(process.execPath,['.steer-check.mjs'],{cwd,encoding:'utf8'});
  writeFileSync(join(cwd,filename),content);
  installPreflight(scope);
  assert.ok(!readFileSync(join(cwd,'.steer-check.mjs'),'utf8').includes(quality.carry));
  manifest.quality.items=[];save();
  assert.match(run().stderr,/逐项/);
  assert.throws(()=>prove(scope,'已完成'),/逐项/);
  delete manifest.quality;save();
  assert.match(run().stderr,/quality/);
  assert.throws(()=>prove(scope,'已完成'),/quality/);
  manifest.quality={version:1,items:[resolved,deferred]};save();
  assert.equal(run().status,0);
  writeFileSync(join(cwd,filename),'');manifest.files[0].sha256=hash('');save();
  assert.match(run().stderr,/非空/);
  assert.throws(()=>prove(scope,'已完成'),/非空/);
  writeFileSync(join(cwd,filename),content);manifest.files[0].sha256=hash(content);save();
  const proof=prove(scope,'已核对样例');
  const data=JSON.parse(proof.output);
  assert.equal(hash(proof.output),proof.hash);
  assert.deepEqual(data.quality,manifest.quality);
  assert.deepEqual(JSON.parse(data.evidence).gate,gate);
  assert.ok(data.handoff.digest);
  delete scope.input.quality;
  assert.equal(JSON.parse(prove(scope,'旧派单').output).quality,undefined);
});

const integration={...target,kind:'general',name:'执行测试',role:'测试工程师',integration:true};
const design=()=>({...input(),config:{key:6,stepType:'rd.design',type:'rd.role.design'},
  quality:{version:1,kind:'general',design:true,targets:[target,integration].map((x,i)=>({...x,step:i+5})),
    due:[{...due,canSplit:true}]}});
const designed={...resolved,status:'DESIGNED',step:6,evidence:'已核对字段和查询入口，尚缺授权环境',
  sample:'输入甲乙甲共三条，预期去重两条，实际输出甲乙',suggestion:'在授权环境验证甲乙互不可读'};

test('技术核验仅限普通设计，必须保留到期编号、独立演算、可接收的实测步骤和名额',()=>{
  const source=design(),rules=qualityRules(source);
  assert.match(qualityGuide(source),/合成样例.*离线运行/);
  assert.equal(qualityIssue(result([designed]),rules),undefined);
  const fresh={...designed,title:'新问题'};
  delete fresh.id;
  assert.equal(qualityIssue(result([resolved,fresh]),rules),undefined);
  assert.match(qualityIssue(result([designed,fresh]),rules),/超出/);
  for(const patch of [{config:{key:3,type:'rd.design'}},{config:{key:6,type:'rd.verify'}},{repair:{}},
    {returnToReview:0},{review:{mode:'revise'}},{authorizedAction:true},{rerunOf:1}])
    assert.throws(()=>qualityRules({...source,...patch}),/派单/);
  for(const patch of [{step:5},{kind:'java'},{id:'不存在'},{sample:''},{sample:'太短'},
    {sample:designed.evidence},{verification:'INTEGRATION'},{status:'DEFERRED'},{step:9}])
    assert.ok(qualityIssue(result([{...designed,...patch}]),rules));
  assert.match(qualityIssue(result([designed]),qualityRules(input())),/技术设计/);
  delete source.quality.due[0].canSplit;
  assert.match(qualityIssue(result([designed]),qualityRules(source)),/技术设计/);
  source.quality.targets=[];
  assert.match(qualityIssue(result([resolved,fresh]),qualityRules(source)),/integration/);
});

test('实测接手后不能再延期，受阻如实保留，实测声明和依据缺一不可',()=>{
  const source={...input(),config:{key:12,type:'rd.verify'},quality:{version:1,kind:'general',targets:[target],
    due:[{...due,live:true}]}};
  const rules=qualityRules(source);
  assert.match(qualityGuide(source),/真实联调/);
  assert.match(qualityIssue(result([resolved]),rules),/INTEGRATION/);
  assert.match(qualityIssue(result([{...resolved,verification:'MOCK'}]),rules),/INTEGRATION/);
  assert.match(qualityIssue(result([designed]),rules),/技术设计/);
  assert.match(qualityIssue(result([{...deferred,id,kind:'general'}]),rules),/再次延期/);
  assert.equal(qualityIssue(result([{...resolved,status:'OPEN',suggestion:'缺授权环境'}],'blocked'),rules),undefined);
  const item={...resolved,verification:'INTEGRATION',evidence:'隔离验收环境中，乙读取甲的记录返回拒绝'};
  const data={outcome:'completed',files:[{name:'联调.md',content:'缺少实测记录'}]};
  assert.throws(()=>confirmQuality(source,result([item]),data),/原文/);
  data.files[0].content=item.evidence;
  confirmQuality(source,result([item]),data);
  assert.deepEqual(data.quality.items,[item]);
});

test('沙箱与最终交付都验证首份正文，不能只在清单中写演算或依据',t=>{
  const base=realpathSync(mkdtempSync(join(tmpdir(),'steer-design-')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const job={development:design(),rule:{},context:{events:[{id:'steer-302'}]}};
  const scope=isolate(base,job);
  scope.readSet={files:[],index:[]};
  const {task,event,name,cwd}=scope;
  installPreflight(scope);
  function check(content,filename='契约.md'){
    writeFileSync(join(cwd,filename),content);
    writeFileSync(join(cwd,name),JSON.stringify({...result([designed]),task,event,handoff:[],
      files:[{name:filename,sha256:hash(content)}]}));
    return spawnSync(process.execPath,['.steer-check.mjs'],{cwd,encoding:'utf8'});
  }
  for(const record of [designed.sample,designed.evidence]){
    assert.match(check(record).stderr,/原文/);
    assert.throws(()=>prove(scope,'演算记录'),/原文/);
  }
  const full=[designed.evidence,designed.sample].join('\n');
  assert.throws(()=>confirmQuality(job.development,result([designed]),{files:[{name:'契约.html',content:full}]}),/原文/);
  const ready=check(full);
  assert.equal(ready.status,0,ready.stderr);
  assert.equal(JSON.parse(prove(scope,'演算记录').output).quality.items[0].id,id);
});

const retest=()=>({...input(),config:{key:12,type:'rd.verify'},
  quality:{version:1,kind:'general',targets:[],due:[{...due,repairRetest:true}]}});
const record='回归执行与缺陷记录A',observation='双击后只生成一条记录';
const report={name:'docs/team/project/'+record+'.md',sha256:hash(observation)};

test('返工复测只认本轮清单可回读的报告名称，报告名不能充当观察或掩盖失败',()=>{
  const rules=qualityRules(retest());
  const check=(evidence,files=[report])=>qualityIssue({...result([{...resolved,evidence}]),files},rules);
  const cite='《'+record+'》';
  assert.equal(check(observation),undefined);
  for(const ext of ['md','txt','json']){
    const name=record+'.'+ext,file={...report,name:'docs/team/project/'+name};
    assert.equal(check(cite+observation,[file]),undefined);
    assert.equal(check('《'+name+'》'+observation,[file]),undefined);
  }
  assert.equal(check('《说明》'+cite+observation,[report,{...report,name:'说明.txt'}]),undefined);
  assert.match(check('《说明》'+cite+' 仅有七个字内容 ',[report,{...report,name:'说明.txt'}]),/至少 8 字/);
  assert.match(check('《说明》'+' 仅有七个字内容 ',[{...report,name:'说明.txt'}]),/至少 8 字/);
  for(const files of [[],[null],[{name:report.name}],[{...report,sha256:'z'.repeat(64)}],
    [{...report,name:record+'.html'}],[{...report,name:record.toLowerCase()+'.md'}],
    [{...report,name:'旧'+record+'.md'}],[...Array(4).fill({...report,name:'说明.txt'}),report]])
    assert.match(check(cite+observation,files),/清单前 4 项/);
  const fifth=[...Array(4).fill(report),{...report,name:'完整执行记录.txt'}];
  assert.match(check('《完整执行记录》通过',fifth),/清单前 4 项/);
  assert.equal(check(cite+observation,fifth),undefined);
  for(const text of [record,report.name,'《'+report.name+'》',cite+'另有缺陷','缺陷'+cite,'测试'+cite+'失败'])
    assert.match(check(text+observation),/保留 OPEN/);
  const failures=['未实现','尚未开发','代码缺失','待修复','需要修复','待决定','请决定','异常未修','无法通过','仍失败',
    '断言错误','不符合预期','仍有问题','实际不符','未修复','本步必须','不可延期','不能延期','必须先'];
  for(const action of ['测试','自测','编译','构建','断言','联调','用例','验收','实测','检查','验证','回归','实现'])
    for(const status of ['失败','未通过','报错','不通过'])failures.push(action+'尚'+status);
  for(const phrase of failures){
    assert.match(check(cite+observation+phrase),/保留 OPEN/);
    assert.match(check('《缺陷'+phrase+'》'+observation,[{...report,name:'缺陷'+phrase+'.md'}]),/保留 OPEN/);
  }
  const failed={...resolved,evidence:'原始缺陷仍未修复，双击产生两份记录'};
  assert.equal(qualityIssue(result([failed]),qualityRules(input())),undefined);
  assert.equal(qualityIssue(result([{...failed,status:'OPEN',suggestion:'回原岗位继续修复'}],'blocked'),rules),undefined);
});

test('沙箱预检和节点对复测结案一致，摘要、首件逐字摘录及原始编号均不可省略',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-retest-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const scope=isolate(root,{development:retest(),rule:{},context:{events:[{id:'steer-303'}]}});
  scope.readSet={files:[],index:[]};
  const {task,event,name,cwd}=scope;
  installPreflight(scope);
  const evidence='《'+record+'》01 '+observation;
  const reportName=record+'.md';
  const check=(text,body=text,sha256=hash(observation))=>{
    const files=[{name:'核验.txt',sha256:hash(body)},{name:reportName,sha256}];
    writeFileSync(join(cwd,'核验.txt'),body);
    writeFileSync(join(cwd,reportName),observation);
    writeFileSync(join(cwd,name),JSON.stringify({...result([{...resolved,evidence:text}]),task,event,handoff:[],files}));
    return spawnSync(process.execPath,['.steer-check.mjs'],{cwd,encoding:'utf8'});
  };
  assert.match(check(evidence+'，回归仍失败').stderr,/quality 第 1 项.*保留 OPEN/);
  assert.throws(()=>prove(scope,'回归完成'),/保留 OPEN/);
  assert.match(check(evidence,observation).stderr,/原文/);
  assert.throws(()=>prove(scope,'回归完成'),/原文/);
  assert.match(check(evidence,evidence,hash('错误摘要')).stderr,/摘要不符/);
  assert.equal(prove(scope,'回归完成'),undefined);
  const ready=check(evidence);
  assert.equal(ready.status,0,ready.stderr);
  const data=JSON.parse(prove(scope,'回归完成').output);
  assert.deepEqual(data.quality.items,[{...resolved,evidence}]);
  assert.equal(data.files[0].content,evidence);
});
