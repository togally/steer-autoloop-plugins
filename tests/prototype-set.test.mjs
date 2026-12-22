import test from 'node:test';
import assert from 'node:assert/strict';
import * as checks from '../steer-engine-management/development-preflight.mjs';

for(const root of ['guide/desktop','another/place/ui']){
  test('两次重建和拒绝混版 '+root,()=>{
    const entry=root+'/page.html',build=root+'/parts/build-view.py';
    const script=root+'/parts/view.js',style=root+'/parts/layout.css';
    const shell='x'.repeat(2**21);
    const render=(js,css)=>shell+'<style>'+css+'</style><script>'+js+'</script>';
    const files=new Map([[build,"target=Path('../page.html')\nPath('layout.css').read_text()+Path('view.js').read_text()"],
      [script,'show()'],[style,'body{}'],[entry,render('show()','body{}')]]);
    const set=checks.prototypeSet(build,n=>files.get(n));
    assert.equal(set.entry,entry);
    for(const text of ['first()','second()']){
      files.set(script,text);
      assert.throws(()=>checks.verifySet(set,n=>files.get(n)));
      files.set(entry,render(text,'body{}'));
      const copy=new Map(JSON.parse(JSON.stringify([...files])));
      checks.verifySet(set,n=>copy.get(n));
      assert.equal(copy.get(entry),files.get(entry));
      for(const name of files.keys())assert.throws(()=>checks.verifySet(set,n=>n===name?undefined:copy.get(n)));
      for(const name of [entry,build])assert.throws(()=>checks.verifySet(set,n=>copy.get(n)+(n===name?'!':'')));
      const repo={kind:'docs',prefix:'docs/demo/app',prototypeSet:set};
      const list=names=>checks.manifestIssues(names.map(n=>({name:repo.prefix+'/'+n})), '',[repo],false);
      assert.deepEqual(list([entry,script,style]),[]);
      for(const name of [root+'/new.html',root+'/parts/extra.js',build])assert.ok(list([entry,name]).length);
      assert.ok(list([script]).length);
    }
  });
}
test('敏感赋值和私有路径仍拦截',()=>{
  for(const text of ['pass'+'word="example"','/Us'+'ers/example'])assert.ok(checks.fileIssue('docs/a.js',text,0));
});

import {exercise} from '../steer-engine-management/rd-interactions.mjs';
test('短时遮挡消退后复查，持续遮挡报告步骤与覆盖物',async()=>{
  for(const transient of [true,false]){
    let calls=0;
    const frame={getByText:()=>({filter:()=>({first:()=>({waitFor:async()=>{}})})}),
      locator:()=>({count:async()=>0}),evaluate:async fn=>fn.name==='layout'?0:
        ++calls>2&&transient?true:'H1[0] 被 ASIDE[0] 遮挡'};
    const result=await exercise(frame,{waitForTimeout:async()=>{}},[{op:'text',arg:'标题'}],function layout(){},async()=>null);
    assert.equal(result.ok,transient);
    if(!transient)assert.match(result.summary,/第 1 步.*H1.*ASIDE/);
  }
});

import {lazyJava,validateChecks} from '../steer-engine-management/rd-checks.mjs';
test('混合仓插件可接单，实际改服务必须具备最终测试记录',()=>{
  const repo={prefix:'code/team/service',kind:'code'};
  const plan={kind:'java',repos:[repo]};
  assert.equal(lazyJava(plan,[repo]),false);
  assert.equal(lazyJava(plan,[repo,{kind:'code'}]),true);
  const scope={verification:{plan,evidence:new Map(),failures:new Map()},input:{config:{key:13}}};
  const delivery=name=>validateChecks(scope,{files:[{name,sha256:'abc'}]},false);
  delivery('code/team/plugin/file.mjs');
  assert.throws(()=>delivery(repo.prefix+'/pom.xml'),/尚未完成实测/);
});
test('新派原型、界面和评审使用同一冻结入口',()=>{
  const data=new Map([['view/build.py',"target=Path('../index.html')\nPath('code.js').read_text()"],
    ['index.html','<script>main()</script>'],['view/code.js','main()']]);
  const prompts=new Set();
  for(const [type,key] of [['rd.design',3],['rd.design',53],['rd.design',54],['rd.design',58],['rd.review',52]]){
    assert.ok(checks.prototypeRole({type,key}));
    const repo={prefix:'docs/a/project',before:'a'.repeat(40)};
    const guide=checks.prototypeGuide(repo,[...data.keys()],n=>data.get(n));
    assert.ok(guide.includes('docs/a/project/index.html')&&guide.includes(repo.before)&&guide.includes('评审只读'));
    prompts.add(guide);
  }
  assert.equal(prompts.size,1);
  assert.equal(checks.prototypeRole({type:'rd.develop',key:13}),false);
});

test('显式编码也要锁定历史入口，无法解析的读取不能绕过',()=>{
  const repo={prefix:'docs/a/project',kind:'docs'};
  const files={'ui/build.py':"target=Path('../home.html')\nPath('view.js').read_text(encoding='utf-8')",
    'ui/view.js':'show()','home.html':'<script>show()</script>'};
  const guide=()=>checks.prototypeGuide(repo,Object.keys(files),n=>files[n]);
  assert.match(guide(),/home.html/);
  assert.ok(checks.manifestIssues([{name:repo.prefix+'/demo.html'}],'',[repo],false).length);
  files['ui/build.py']=files['ui/build.py'].replace("'utf-8'",'unknown');
  assert.throws(guide);
  assert.match(checks.prototypeGuide({},[],()=>{}),/尚未识别/);
});

test('短暂露出后持续遮挡不能通过，重新打开后稳定可见才通过',async()=>{
  for(const stable of [false,true]){
    let calls=0;
    const frame={locator:()=>({count:()=>0}),evaluate:fn=>fn.name==='layout'?0:
      ++calls===2||stable&&calls>3?true:'H1 被 ASIDE 遮挡'};
    const result=await exercise(frame,{keyboard:{press(){}},waitForTimeout(){}},[{op:'Enter'}],function layout(){},()=>null);
    assert.equal(result.ok,stable);
    if(!stable)assert.match(result.summary,/第 1 步.*H1.*ASIDE/);
  }
});

test('预览只有唯一候选时可以点击',async()=>{
  for(const count of [2,0,1]){
    let clicks=0;
    const loc={or(){return this},filter(){return this},count:()=>count,waitFor(){if(count!==1)throw Error()},
      evaluateAll:fn=>fn(Array.from({length:count},(_,x)=>({tagName:'BUTTON',getBoundingClientRect:()=>({x,y:5})}))),
      evaluate:()=>null,scrollIntoViewIfNeeded(){},hover(){},click(){clicks++}};
    const frame={url:()=>'',getByLabel:()=>loc,getByPlaceholder:()=>loc,getByRole:()=>loc,
      locator:()=>({count:()=>0}),evaluate:fn=>fn.name==='layout'?0:true};
    const result=await exercise(frame,{waitForTimeout(){}},[{op:'click',arg:'预览'}],function layout(){},()=>null);
    assert.equal(result.ok,count===1);
    assert.equal(clicks,Number(count===1));
    if(count===2)assert.match(result.summary,/BUTTON\(0,5\).*BUTTON\(1,5\)/);
    if(count!==1)assert.match(result.summary,new RegExp('第 1 步.*预览.*候选.*'+count));
  }
});

for(const space of ['', ' ']){
  test('原入口声明括号内空格数 '+space.length+'，拒绝另交演示页',()=>{
    const repo={prefix:'docs/a/b',kind:'docs'};
    const data={'ui/build.py':"target=Path("+space+"'../home.html')\ntarget.write_text(Path('a.js').read_text(encoding='utf-8'))",
      'ui/a.js':'run()','home.html':'run()'};
    checks.prototypeGuide(repo,Object.keys(data),n=>data[n]);
    assert.ok(checks.manifestIssues([{name:'docs/a/b/demo.html'}],'',[repo],false).length);
    assert.equal(repo.prototypeSet.entry,'home.html');
  });
}
test('疑似历史构建不能按空项目放行，无历史稿仍可新建',()=>{
  const repo={prefix:'docs/a/b',kind:'docs'};
  for(const target of ["Path('../'+name+'.html')","Path(output)","Path('../home.html')\ntarget=Path('../other.html')"]){
    assert.throws(()=>checks.prototypeGuide(repo,['ui/build.py'],()=>'target='+target+"\ntarget.write_text(Path('a.js').read_text())"),/历史入口/);
  }
  checks.prototypeGuide(repo,['build.py'],()=>'print(1)');
  assert.deepEqual(checks.manifestIssues([{name:'docs/a/b/new.html'}],'',[repo],false),[]);
});
for(const start of [80,300]){
  test(start+' 毫秒起持续遮挡仍报告步骤、标题和覆盖物',async()=>{
    let time=0;
    const frame={locator:()=>({count:()=>0}),evaluate:fn=>fn.name==='layout'?0:
      time<start&&(start===80||time>=100)?true:'H1[0] 被 ASIDE[0] 遮挡'};
    const page={keyboard:{press(){}},waitForTimeout(ms){time+=ms;}};
    const result=await exercise(frame,page,[{op:'Enter'}],function layout(){},()=>null);
    assert.equal(result.ok,false,'停止时间 '+time);
    assert.match(result.summary,/第 1 步.*H1.*ASIDE/);
  });
}
