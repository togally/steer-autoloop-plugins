import test from 'node:test';
import assert from 'node:assert/strict';
import * as checks from '../steer-engine-management/development-preflight.mjs';

for(const root of ['guide/desktop','another/place/ui']){
  test('两次重建和拒绝混版 '+root,()=>{
    const entry=root+'/page.html',build=root+'/parts/build-view.py';
    const script=root+'/parts/view.js',style=root+'/parts/layout.css';
    const shell='x'.repeat(2**21);
    const render=(js,css)=>shell+'<style>'+css+'</style><script>'+js+'</script>';
    const files=new Map([[build,"from pathlib import Path\ntarget=Path('../page.html')\ntarget.write_text(Path('layout.css').read_text()+Path('view.js').read_text())"],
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

import {exercise,probeSkip} from '../steer-engine-management/rd-interactions.mjs';
test('短时遮挡消退后复查，持续遮挡报告步骤与覆盖物',async()=>{
  for(const transient of [true,false]){
    let calls=0;
    const frame={getByText:()=>({filter:()=>({first:()=>({waitFor:async()=>{}})})}),
      locator:()=>({count:async()=>0}),evaluate:async fn=>fn.name==='layout'?0:fn.name==='moving'?false:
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
  const data=new Map([['view/build.py',"from pathlib import Path\ntarget=Path('../index.html')\ntarget.write_text(Path('code.js').read_text())"],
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
  const files={'ui/build.py':"from pathlib import Path\ntarget=Path('../home.html')\ntarget.write_text(Path('view.js').read_text(encoding='utf-8'))",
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
    const frame={locator:()=>({count:()=>0}),evaluate:fn=>fn.name==='layout'?0:fn.name==='moving'?false:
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
      locator:()=>({count:()=>0}),evaluate:fn=>fn.name==='layout'?0:fn.name==='moving'?false:true};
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
    const data={'ui/build.py':"from pathlib import Path\ntarget=Path("+space+"'../home.html')\ntarget.write_text(Path('a.js').read_text(encoding='utf-8'))",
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
    const frame={locator:()=>({count:()=>0}),evaluate:fn=>fn.name==='layout'?0:fn.name==='moving'?false:
      time<start&&(start===80||time>=100)?true:'H1[0] 被 ASIDE[0] 遮挡'};
    const page={keyboard:{press(){}},waitForTimeout(ms){time+=ms;}};
    const result=await exercise(frame,page,[{op:'Enter'}],function layout(){},()=>null);
    assert.equal(result.ok,false,'停止时间 '+time);
    assert.match(result.summary,/第 1 步.*H1.*ASIDE/);
  });
}

for(const typed of [false,true]){
  test(typed?'带类型的再次赋值不能锁定旧入口':'构建脚本改名后仍拒绝演示页',()=>{
    const repo={prefix:'docs/a/b',kind:'docs'};
    const data={'ui/a.js':'run()','old.html':'run()','home.html':'run()'};
    data[typed?'ui/build.py':'ui/buildView.py']=[
      'from pathlib import Path',"target=Path('../old.html')",typed?"target: Path = Path('../home.html')":'',
      "target.write_text(Path('a.js').read_text())"
    ].join('\n');
    const guide=()=>checks.prototypeGuide(repo,Object.keys(data),n=>data[n]);
    if(typed)return assert.throws(guide,/无法唯一确认历史入口/);
    guide();
    assert.ok(checks.manifestIssues([{name:'docs/a/b/demo.html'}],'',[repo],false).length);
    assert.equal(repo.prototypeSet.entry,'old.html');
  });
}

for(const end of [0,1100,Infinity]){
  test('退场跨越观察窗口，动画结束时间 '+end,async()=>{
    let time=0;
    const frame={locator:()=>({count:()=>0}),evaluate:fn=>{
      if(fn.name==='layout')return 0;
      if(fn.name==='moving')return time<end;
      return time<100||time>=500&&time<950||!end&&time>=500?'H1[0] 被 ASIDE[0] 遮挡':true;
    }};
    const page={keyboard:{press(){}},waitForTimeout(ms){time+=ms;}};
    const result=await exercise(frame,page,[{op:'Enter'}],function layout(){},()=>null);
    if(!end)assert.match(result.summary||'',/第 1 步.*H1.*ASIDE/,'停止时间 '+time);
    else if(end===Infinity)assert.match(result.summary||'',/第 1 步.*超时/);
    else assert.ok(result.ok&&time>=end+150,'停止时间 '+time);
  });
}

test('发布工具写入网页时，资源目录不能被当成原型入口',()=>{
  const files={'release/compose.py':"target = output / 'assets'\n(output / 'index.html').write_text(html)"};
  const repo={prefix:'docs/a/b',kind:'docs'};
  checks.prototypeGuide(repo,Object.keys(files),n=>files[n]);
  assert.equal(repo.prototypeSet,undefined);
});

for(const mode of ['output','rebind','static']){
  test('冻结入口拒绝错页 '+mode,()=>{
    const repo={prefix:'docs/a/b',kind:'docs',before:'b'.repeat(40)};
    const data={'ui/index.html':'run()'};
    if(mode!=='static')Object.assign(data,{'ui/a.js':'run()','old.html':'run()',
      'ui/compose.py':"from pathlib import Path\noutput=Path('../old.html')\n"+(mode==='rebind'?"(output)=Path('../index.html')\n":'')+
        "output.write_text(Path('a.js').read_text())"});
    const guide=()=>checks.prototypeGuide(repo,Object.keys(data),n=>data[n]);
    if(mode==='rebind')return assert.throws(guide,/历史入口/);
    guide();
    assert.equal(repo.prototypeSet?.entry,mode==='static'?'ui/index.html':'old.html');
    assert.ok(checks.manifestIssues([{name:'docs/a/b/temp/demo.html'}],'',[repo],false).length);
  });
}
for(const [outer,actual] of [['old','new'],['new','old']]){
  test('函数参数遮蔽外层入口时停止交付 '+outer,()=>{
    const repo={prefix:'docs/a/b',kind:'docs'};
    const data={'ui/a.js':'run()','old.html':'run()','new.html':'run()',
      'ui/compose.py':[
        'from pathlib import Path',"output=Path('../"+outer+".html')",
        'def build(output):',"    output.write_text(Path('a.js').read_text())",
        "build(Path('../"+actual+".html'))"
      ].join('\n')};
    assert.throws(()=>checks.prototypeGuide(repo,Object.keys(data),n=>data[n]),/无法唯一确认历史入口/);
    assert.equal(repo.prototypeSet,undefined);
  });
}

test('抽屉内遮挡物已移开时仍等待抽屉退场并复查',async()=>{
  let time=0;
  const cover={},drawer={contains:node=>node===cover};
  const document={
    [Symbol.for('steer.obstruction')]:[cover],
    getAnimations:()=>time<1100?[{playState:'running',effect:{
      target:drawer,getComputedTiming:()=>({endTime:1100})
    }}]:[]
  };
  const frame={locator:()=>({count:()=>0}),evaluate:(fn,arg)=>{
    if(fn.name==='layout')return 0;
    if(fn.name==='moving')return Function('document','arg','return ('+fn+')(arg)')(document,arg);
    return time<100?'H1[0] 被 ASIDE[0] 遮挡':true;
  }};
  const page={keyboard:{press(){}},waitForTimeout(ms){time+=ms;}};
  const result=await exercise(frame,page,[{op:'Enter'}],function layout(){},()=>null);
  assert.ok(result.ok&&time>=1250,'停止时间 '+time);
});

for(const subtitle of [false,true])for(const playState of ['paused','running'])for(const blocked of [true,false]){
  test('页脚动画不影响标题 '+subtitle+' '+playState+' '+blocked,async()=>{
    let time=0;
    const title={},secondary={},drawer={};
    const footer={tagName:'FOOTER',contains:node=>subtitle&&node===secondary};
    const document={getAnimations:()=>[{playState,effect:{target:footer,getComputedTiming:()=>({endTime:5000})}}],
      [Symbol.for('steer.obstruction')]:[title,drawer],
      querySelectorAll:()=>subtitle?[title,secondary]:[title]};
    const frame={locator:()=>({count:()=>0}),evaluate:(fn,arg)=>{
      if(fn.name==='layout')return 0;
      if(fn.name==='moving')return Function('document','arg','return ('+fn+')(arg)')(document,arg);
      return time<100||blocked&&time>=500?'H1[0] 被 ASIDE[0] 遮挡':true;
    }};
    const result=await exercise(frame,{keyboard:{press(){}},waitForTimeout(ms){time+=ms;}},
      [{op:'Enter'}],function layout(){},()=>null);
    if(blocked)assert.match(result.summary,/第 1 步.*H1.*ASIDE/);
    else assert.ok(result.ok,result.summary);
  });
}

test('跳转检查遇到遮挡时保留键盘失败并给出标题与覆盖物',async()=>{
  const responses=['#main',true,false,'H1[0] 被 ASIDE[0] 遮挡'];
  const result=await probeSkip({evaluate:()=>responses.shift()},
    {keyboard:{press:key=>assert.equal(key,'Tab')},waitForTimeout(){}});
  assert.equal(result.ok,false);
  assert.match(result.summary,/第 1 步.*Tab.*H1.*ASIDE.*遮挡/);
});

test('没有写入关系或多个独立页面时不猜入口',()=>{
  assert.throws(()=>checks.prototypeGuide({},['a.html','b.html'],()=>''),/历史入口/);
  assert.throws(()=>checks.prototypeGuide({},['ui/x.py'],()=>
    "output=Path('../old.html')\nPath('a.js').read_text()"),/历史入口/);
});

for(const [outer,actual] of [['old','new'],['new','old']]){
  test('同名 Path 将入口改到另一页时拒绝交付 '+outer,()=>{
    const data={'ui/a.js':'run()','old.html':'run()','new.html':'run()'};
    for(const source of [
      'from pathlib import Path as File\ndef Path(name):\n    return File("../'+actual+'.html" if name == "../'+outer+'.html" else name)',
      'from other import Path','from pathlib import Path\nPath = redirect',''
    ]){
      data['ui/compose.py']=source+"\noutput=Path('../"+outer+".html')\noutput.write_text(Path('a.js').read_text())";
      const repo={prefix:'docs/a/b',kind:'docs'};
      assert.throws(()=>checks.prototypeGuide(repo,Object.keys(data),n=>data[n]),/无法唯一确认历史入口/);
      assert.equal(repo.prototypeSet,undefined);
    }
  });
}

function evaluatePage(document,fn,arg){
  return Function('document','arg','self','getComputedStyle','innerWidth','innerHeight',
    'return ('+fn+')(arg)')(document,arg,{origin:'null'},()=>({opacity:'1'}),375,667);
}

for(const state of ['隐藏','移除','持续遮挡']){
  test('相邻侧栏动画不影响抽屉'+state,async()=>{
    let time=0;
    const title={tagName:'H1',checkVisibility:()=>true,closest:()=>null,scrollIntoView(){},
      getBoundingClientRect:()=>({}),getClientRects:()=>[{left:0,right:20,top:0,bottom:20,width:20,height:20}],
      contains:n=>n===title};
    const drawer={tagName:'ASIDE',get isConnected(){return state!=='移除'||time<100;}};
    const neighbor={tagName:'ASIDE',contains:()=>false};
    const document={querySelector:()=>null,body:{querySelectorAll:()=>[title]},
      elementFromPoint:()=>time<100||state==='持续遮挡'?drawer:title,
      getElementsByTagName:tag=>tag==='H1'?[title]:drawer.isConnected?[drawer,neighbor]:[neighbor],
      getAnimations:()=>[{playState:'running',effect:{target:neighbor,getComputedTiming:()=>({endTime:5000})}}]};
    const frame={locator:()=>({count:()=>0}),evaluate:(fn,arg)=>fn.name==='layout'?0:evaluatePage(document,fn,arg)};
    const result=await exercise(frame,{keyboard:{press(){}},waitForTimeout(ms){time+=ms;}},
      [{op:'Enter'}],function layout(){},()=>null);
    if(state==='持续遮挡')assert.match(result.summary,/第 1 步.*H1.*ASIDE.*遮挡/);
    else assert.ok(result.ok,result.summary);
  });
}

for(const [declared,actual] of [['old','new'],['new','old']]){
  for(const changed of ['Path','output']){
    test('间接改写 '+changed+' 时禁止锁定 '+declared+'.html',()=>{
      const repo={prefix:'docs/a/b',kind:'docs'};
      const data={'ui/a.js':'run()','old.html':'run()','new.html':'run()',
        'ui/compose.py':[
          'from pathlib import Path','File=Path',
          changed==='Path'?`globals().update(Path=lambda p: File("../${actual}.html" if p.endswith(".html") else p))`:'',
          `output=Path("../${declared}.html")`,
          changed==='output'?`globals().update(output=Path("../${actual}.html"))`:'',
          "output.write_text(Path('a.js').read_text())"
        ].join('\n')};
      assert.throws(()=>checks.prototypeGuide(repo,Object.keys(data),n=>data[n]),/无法唯一确认历史入口/);
      assert.equal(repo.prototypeSet,undefined);
    });
  }
}

test('同内容双页只接受静态写入目标，拒绝经别名和辅助函数改写',()=>{
  const data={'ui/a.js':'run()','old.html':'run()','new.html':'run()'};
  for(const extra of ['', 'scope=globals\nscope()["output"]=Path("../new.html")',
    'def redirect():\n    globals().update(output=Path("../new.html"))\nredirect()']){
    const repo={prefix:'docs/a/b',kind:'docs'};
    data['ui/compose.py']=['from pathlib import Path','output=Path("../old.html")',extra,
      "output.write_text(Path('a.js').read_text())"].join('\n');
    const guide=()=>checks.prototypeGuide(repo,Object.keys(data),n=>data[n]);
    if(extra){
      assert.throws(guide,/无法唯一确认历史入口/);
      assert.equal(repo.prototypeSet,undefined);
    }else{
      guide();
      assert.equal(repo.prototypeSet.entry,'old.html');
      const issues=page=>checks.manifestIssues([page,'ui/a.js'].map(n=>({name:repo.prefix+'/'+n})),'',[repo],false);
      assert.deepEqual(issues('old.html'),[]);
      assert.ok(issues('new.html').length);
    }
  }
});

for(const [first,last] of [['old','new'],['new','old']]){
  for(const alias of [false,true]){
    test(first+' 写入后'+(alias?'经别名':'直接')+'移动不能锁定原页',()=>{
      const repo={prefix:'docs/a/b',kind:'docs'};
      const data={'ui/a.js':'run()','old.html':'run()','new.html':'run()',
        'ui/compose.py':['from pathlib import Path',`output=Path("../${first}.html")`,
          "output.write_text(Path('a.js').read_text())",alias?'dest=output':'',
          `${alias?'dest':'output'}.replace("../${last}.html")`].join('\n')};
      assert.throws(()=>checks.prototypeGuide(repo,Object.keys(data),n=>data[n]),/无法唯一确认历史入口/);
      assert.equal(repo.prototypeSet,undefined);
    });
  }
}

test('允许读取文本后连续替换',()=>{
  const data={'ui/a.js':'run()','old.html':'run()',
    'ui/compose.py':`from pathlib import Path
output=Path("../old.html")
text=Path("a.js").read_text()
output.write_text(text.replace("a","b").replace("b","c"))`};
  assert.equal(checks.prototypeSet('ui/compose.py',n=>data[n]).entry,'old.html');
});

for(const [reason,source] of [
  ['动态拼接资源名','output.write_text(Path("a."+"js").read_text())'],
  ['参数遮蔽入口','def read(output):\n    return output.read_text()\noutput.write_text(read(Path("other"))+Path("a.js").read_text())'],
  ['先读取再改变目录','import os\ns=Path("a.js").read_text()\nos.chdir(Path(__file__).resolve().parent)\noutput.write_text(s)']
]){
  test(reason+'时停止推断读写范围',()=>{
    const data={'ui/a.js':'run()','old.html':'run()',
      'ui/compose.py':'from pathlib import Path\noutput=Path("../old.html")\n'+source};
    assert.throws(()=>checks.prototypeGuide({prefix:'docs/a/b',kind:'docs'},Object.keys(data),n=>data[n]),/无法确认|无法唯一确认/);
  });
}

for(const [first,last] of [['old','new'],['new','old']]){
  for(const pages of [1,2]){
    for(const mode of ['不移动','直接移动','别名移动']){
      for(const [read,write,convert] of [
        ['text','text',''],['text','bytes','.encode()'],['bytes','text','.decode()'],['bytes','bytes','']
      ]){
        test(`拼接扩展名时停止生成清单 ${read}到${write}：${pages}页 ${first} ${mode}`,()=>{
          const repo={prefix:'docs/a/b',kind:'docs'};
          const data={'ui/a.js':'run()',[first+'.html']:'run()',
            'ui/compose.py':['from pathlib import Path',`output=Path("../${first}."+"html")`,
              `output.write_${write}(Path("a."+"js").read_${read}()${convert})`,
              mode==='别名移动'?'dest=output':'',
              mode==='不移动'?'':`${mode==='别名移动'?'dest':'output'}.replace("../${last}."+"html")`
            ].join('\n')};
          if(pages===2)data[last+'.html']='run()';
          assert.throws(()=>checks.prototypeGuide(repo,Object.keys(data),n=>data[n]),/无法唯一确认历史入口，构建读写范围不明 ui\/compose\.py/);
          assert.equal(repo.prototypeSet,undefined);
        });
      }
    }
  }
}

test('同一脚本缓存不跨项目复用目录判断',()=>{
  const script='from pathlib import Path\nsource=Path("a."+"js")\noutput=Path("../old."+"html")\noutput.write_text(source.read_text())';
  const guide=files=>checks.prototypeGuide({},Object.keys(files),n=>files[n]);
  assert.throws(()=>guide({'tools/job.py':script}),/构建读写范围不明/);
  const helper='output.write_text(source.read_text())';
  assert.match(guide({'tools/job.py':helper}),/尚未识别/);
  assert.throws(()=>guide({'ui/job.py':helper,'old.html':'run()'}),/构建读写范围不明/);
  assert.throws(()=>guide({'ui/job.py':script,'old.html':'run()'}),/构建读写范围不明/);
  assert.throws(()=>guide({'ui/job.py':script,'ui/a.js':'run()'}),/构建读写范围不明/);
});

test('发布工具在原型目录外按字节读写，不影响静态入口',()=>{
  const repo={prefix:'docs/a/b',kind:'docs'};
  const files={'guide/index.html':'page','release/compose.py':[
    'def package(source, output):','    body=source.read_bytes()',
    '    (output / "a.js").write_bytes(body)','    (output / "index.html").write_text(body.decode())'
  ].join('\n')};
  checks.prototypeGuide(repo,Object.keys(files),n=>files[n]);
  assert.equal(repo.prototypeSet.entry,'guide/index.html');
});

for(const source of [
  'read=src.read_bytes\nwrite=dest.write_bytes\nwrite(read())',
  'with open(src,"rb") as f, open(dest,"wb") as out:\n    out.write(f.read())',
  'dest.write_bytes(src.read_bytes())'
]){
  test('原型目录内拒绝无法静态核实的读写 '+source.split('\n')[0],()=>{
    const repo={prefix:'docs/a/b',kind:'docs'};
    const files={'guide/index.html':'page','guide/ui/job.py':source};
    assert.throws(()=>checks.prototypeGuide(repo,Object.keys(files),n=>files[n]),/构建读写范围不明 guide\/ui\/job\.py/);
    assert.equal(repo.prototypeSet,undefined);
  });
}

test('读取页面后向临时流写入文本不构成路径写入',()=>{
  const files={'guide/index.html':'page','guide/ui/sync.py':[
    'from pathlib import Path','root=Path(".")','data=(root / "index.html").read_text()',
    'with tempfile.NamedTemporaryFile(mode="w") as writer:','    writer.write(data)'
  ].join('\n')};
  const repo={prefix:'docs/a/b',kind:'docs'};
  checks.prototypeGuide(repo,Object.keys(files),n=>files[n]);
  assert.equal(repo.prototypeSet.entry,'guide/index.html');
});

const temporaryPage = [
  'from pathlib import Path', 'import tempfile', 'ext="html"',
  'with tempfile.NamedTemporaryFile(mode="w",dir="..",delete=False) as f:',
  '    f.write(Path("a.js").read_text())'
].join('\n');

const pageReplacements = [
  ['临时文件替换变量后缀页面',temporaryPage+'\nPath(f.name).replace("../page."+ext)'],
  ['临时文件替换固定后缀页面',temporaryPage+'\nPath(f.name).replace("../page.html")'],
];

for(const build of ['ui/compose (1).py','ui/.compose.py']){
  for(const [kind,source] of pageReplacements){
    for(const extra of [false,true]){
      test('交付范围外的构建候选 '+build+' '+kind+(extra?' 双页':' 单页'),()=>{
        const repo={prefix:'docs/a/b',kind:'docs'};
        const files={'page.html':'run()','ui/a.js':'run()',[build]:source};
        if(extra)files['other.html']='other';
        assert.throws(()=>checks.prototypeGuide(repo,Object.keys(files),n=>files[n]),
          {message:'无法唯一确认历史入口，构建读写范围不明 '+build});
        assert.equal(repo.prototypeSet,undefined);
      });
    }
  }
}

for(const [kind,source] of [
  ...pageReplacements,
  ['调用别名','from shutil import copyfile as print\nprint(source,destination)'],
  ['字节路径','from shutil import copyfile\ncopyfile(b"a.js",b"../page.html")'],
  ['变量扩展名','from shutil import copyfile\next="js"\ncopyfile("a."+ext,"../page.html")'],
  ['运行时路径','from helper import render\nrender(source, destination)'],
  ['复制文件','from shutil import copyfile\ncopyfile("a.js","../page.html")'],
  ['文件流读入','from pathlib import Path\nfrom io import FileIO\n'+
    'Path("../page.html").write_bytes(FileIO("a.js","r").read())'],
  ['文件流写出','from pathlib import Path\nfrom io import FileIO\n'+
    'with FileIO("../page.html","w") as out:\n    out.write(Path("a.js").read_bytes())'],
  ['拼接文件名','from helper import render\nrender("a."+"js","../page."+"ht"+"ml")'],
  ['未知构建函数','from helper import render\nrender("a.js","../page.html")']
]){
  for(const extra of [false,true]){
    test('未证实构建关系时停止登记 '+kind+(extra?' 双页':' 单页'),()=>{
      const repo={prefix:'docs/a/b',kind:'docs'};
      const files={'page.html':'run()','ui/a.js':'run()','ui/compose.py':source};
      if(extra)files['other.html']='other';
      assert.throws(()=>checks.prototypeGuide(repo,Object.keys(files),n=>files[n]),
        /构建读写范围不明 ui\/compose\.py/);
      assert.equal(repo.prototypeSet,undefined);
    });
  }
}

test('双宽各十二步静态检查保留三次采样，累计等待少于六秒',async()=>{
  let elapsed=0,hits=0,keys=0;
  const frame={locator:()=>({count:()=>0}),evaluate:fn=>{
    if(fn.name==='layout')return 0;
    if(fn.name==='moving')return false;
    hits++;
    return true;
  }};
  const page={keyboard:{press(){keys++;}},waitForTimeout(ms){elapsed+=ms;}};
  for(const width of [1280,375]){
    const result=await exercise(frame,page,Array(12).fill({op:'Enter'}),function layout(){},()=>null);
    assert.ok(result.ok,width+' '+result.summary);
  }
  assert.equal(keys,24);
  assert.ok(hits>=72);
  assert.ok(elapsed<6000,'累计等待 '+elapsed+' ms');
});

const orderPage='<body><nav><a href="#orders">订单</a></nav><main id="orders">'+
  '<h1>订单列表</h1><p>等待付款</p><button onclick="pay()">付款</button></main></body>';
const weatherPage='<body><nav>天气</nav><main><h1>天气预报</h1><p>晴</p><button>刷新</button></main></body>';
function singlePage(html=orderPage){
  const repo={kind:'docs',prefix:'docs/a/project',before:'a'.repeat(40)};
  checks.prototypeGuide(repo,['ui/index.html'],()=>html);
  return JSON.parse(JSON.stringify(repo));
}

test('无构建程序的订单入口拒绝另交天气页',()=>{
  const issues=checks.manifestIssues([{name:'docs/a/project/temp/demo.html'}],'result.json',[singlePage()]);
  assert.ok(issues.some(issue=>issue.includes('独立页面')));
});

for(const [scenario,page] of [
  ['天气页改名覆盖',weatherPage],
  ['更换导航',orderPage.replace('订单</a>','天气</a>')],
  ['更换外壳',orderPage.replace('id="orders"','id="weather"')],
  ['更换操作',orderPage.replace('pay()','forecast()')],
  ['注释里藏有原稿',weatherPage+'<!--'+orderPage+'-->']
]){
  test('无构建程序的订单入口拒绝'+scenario,()=>{
    assert.throws(()=>checks.verifySet(singlePage().prototypeSet,()=>page),/历史入口/);
  });
}

test('无构建程序的订单入口允许局部状态文案变化，证据不足只允许原稿',()=>{
  checkBoth(orderPage,'等待付款','已付款');
  const set=singlePage('<main>订单</main>').prototypeSet;
  checks.verifySet(set,()=>'<main>订单</main>');
  assert.throws(()=>checks.verifySet(set,()=>'<main>天气</main>'),/历史入口/);
});

test('无构建程序时空导航、缺操作、交互文案和旧版缺证据均不得推断延续',()=>{
  for(const page of [orderPage.replace('订单</a>','</a>'),orderPage.replace(/<button.*button>/,''),
    orderPage.replace('<p>','<span role="button">').replace('</p>','</span>')]){
    assert.throws(()=>checks.verifySet(singlePage(page).prototypeSet,()=>page.replace('等待付款','晴')),/历史入口/);
  }
  const old={...singlePage().prototypeSet,shell:undefined};
  assert.throws(()=>checks.verifySet(old,()=>weatherPage),/历史入口/);
});

import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('无构建程序时重新计算交付摘要也不能把天气页当作订单入口',()=>{
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'single-page-')));
  const repo=singlePage(),name=repo.prefix+'/'+repo.prototypeSet.entry;
  mkdirSync(join(cwd,repo.prefix,'ui'),{recursive:true});
  function submit(html){
    writeFileSync(join(cwd,name),html);
    const sha256=createHash('sha256').update(html).digest('hex');
    checks.checkSets([repo],[{name,sha256}],cwd);
  }
  assert.throws(()=>submit(weatherPage),/历史入口/);
  checkBoth(orderPage,'等待付款','已付款','清单');
});

for(const tag of ['p','span','li','td','small']){
  test('通用首页保留订单正文依据 '+tag,()=>{
    const row=text=>'<'+tag+'>'+text+'</'+tag+'>';
    const content=row('订单列表')+row('等待付款');
    const body=tag==='td'?'<table><tr>'+content+'</tr></table>':tag==='li'?'<ul>'+content+'</ul>':content;
    const page='<nav>首页</nav><main>'+body+'<button onclick="location.reload()">刷新</button></main>';
    const set=singlePage(page).prototypeSet;
    checks.verifySet(set,()=>page);
    checkBoth(page,'等待付款','已付款');
    assert.throws(()=>checks.verifySet(set,()=>page.replace('订单列表','天气预报').replace('等待付款','晴')),/历史入口/);
  });
}

for(const prefix of ['<h1>首页</h1>','<h1>概览</h1>','<span>今日</span>']){
  for(const tag of ['p','span','li','td','small']){
    for(const channel of ['入口','清单']){
      test('通用前缀不能代替订单正文 '+prefix+' '+tag+' '+channel,()=>{
        const row=text=>'<'+tag+'>'+text+'</'+tag+'>';
        const content=row('订单列表')+row('等待付款');
        const body=tag==='td'?'<table><tr>'+content+'</tr></table>':tag==='li'?'<ul>'+content+'</ul>':content;
        const page='<nav>首页</nav><main>'+prefix+body+'<button onclick="location.reload()">刷新</button></main>';
        const repo=singlePage(page),name=repo.prefix+'/'+repo.prototypeSet.entry;
        const cwd=realpathSync(mkdtempSync(join(tmpdir(),'single-page-')));
        mkdirSync(join(cwd,repo.prefix,'ui'),{recursive:true});
        function submit(html){
          if(channel==='入口')return checks.verifySet(repo.prototypeSet,()=>html);
          writeFileSync(join(cwd,name),html);
          const sha256=createHash('sha256').update(html).digest('hex');
          checks.checkSets([repo],[{name,sha256}],cwd);
        }
        submit(page);
        checkBoth(page,'等待付款','已付款',channel);
        assert.throws(()=>submit(page.replace('订单列表','天气预报').replace('等待付款','晴')),/历史入口/);
      });
      for(const [original,replacement,allowed] of [
        ['今日订单待付款','今日天气有阵雨','今日订单已付款'],
        ['订单详情','天气详情'],
        ['等待付款','天气已付款','已付款'],
        ['今日订单待付款','今日天气待付款'],
      ]){
        test(['冻结正文',original,replacement,prefix,tag,channel].join(' '),()=>{
          const row=text=>'<'+tag+'>'+text+'</'+tag+'>';
          const content=row(original);
          const body=tag==='td'?'<table><tr>'+content+'</tr></table>':tag==='li'?'<ul>'+content+'</ul>':content;
          const page='<nav>首页</nav><main>'+prefix+body+'<button onclick="location.reload()">刷新</button></main>';
          const repo=singlePage(page),name=repo.prefix+'/'+repo.prototypeSet.entry;
          const cwd=realpathSync(mkdtempSync(join(tmpdir(),'single-page-')));
          mkdirSync(join(cwd,repo.prefix,'ui'),{recursive:true});
          function submit(html){
            if(channel==='入口')return checks.verifySet(repo.prototypeSet,()=>html);
            writeFileSync(join(cwd,name),html);
            const sha256=createHash('sha256').update(html).digest('hex');
            checks.checkSets([repo],[{name,sha256}],cwd);
          }
          submit(page);
          if(allowed)checkBoth(page,original,allowed,channel);
          assert.throws(()=>submit(page.replace(original,replacement)),/历史入口/);
        });
      }
    }
  }
}

test('只有通用标题时单段正文也需保留可比对的文字',()=>{
  const page='<nav>首页</nav><main><h1>概览</h1><p>等待付款</p><button>刷新</button></main>';
  const set=singlePage(page).prototypeSet;
  assert.throws(()=>checks.verifySet(set,()=>page.replace('等待付款','天气预报')),/历史入口/);
  checkBoth(page,'等待付款','已付款');
  checkBoth(page,'等待付款','等待确认');
});

test('旧记录只有首尾摘要时只接受原稿',()=>{
  const set=singlePage().prototypeSet;
  set.shell.fields=set.shell.fields.map(({full})=>({full,last:createHash('sha256').update('付款').digest('hex')}));
  checks.verifySet(set,()=>orderPage);
  assert.throws(()=>checks.verifySet(set,()=>orderPage.replace('等待付款','已付款')),/历史入口/);
});

for(const [title,action,before,after] of [
  ['订单办理','刷新','待确认','已通过'],
  ['苗圃灌溉','启动','缺水','供水正常'],
  ['Telescope scheduling','Refresh','Queued','In progress']
]){
  test('冻结业务标题和操作可核对单个正文变化 '+title,()=>{
    const html='<nav>Home</nav><main><h1>'+title+'</h1><p>'+before+'</p><button>'+action+'</button></main>';
    const set=singlePage(html).prototypeSet;
    const edited=html.replace(before,after);
    checkBoth(html,before,after);
    for(const changed of [edited.replace(title,'Other'),edited.replace(action,'Other')]){
      assert.throws(()=>checks.verifySet(set,()=>changed),/历史入口.*设计评审/);
    }
  });
}

test('不同区域不能借用上一节的标题和控件，保留具体差异',()=>{
  const html='<nav>Home</nav><main><section><h1>Telescope scheduling</h1><button>Refresh</button></section>'+
    '<section><p>Weather</p></section></main>';
  assert.throws(()=>checks.verifySet(singlePage(html).prototypeSet,()=>html.replace('Weather','Store')),/历史入口.*设计评审/);
});

test('原稿明确标明的输出值可以变化，控件身份仍须保留',()=>{
  const html='<nav>Home</nav><main><h1>Lab</h1><output for="run">Busy</output><button id="run">Run</button></main>';
  const set=singlePage(html).prototypeSet;
  checkBoth(html,'Busy','Idle');
  assert.throws(()=>checks.verifySet(set,()=>html.replace('Run','Stop')),/控件.*设计评审/);
});

test('英文通用标题和刷新按钮不能掩盖整段业务替换',()=>{
  const html='<nav>Home</nav><main><h1>Overview</h1><p>Manage orders</p><button>Refresh</button></main>';
  const set=singlePage(html).prototypeSet;
  for(const next of ['Manage weather','Weather forecast']){
    assert.throws(()=>checks.verifySet(set,()=>html.replace('Manage orders',next)),/第 1 处 main\/p.*设计评审/);
  }
});

test('同一主区的其他标题下不能借用刷新按钮',()=>{
  const html='<nav>Home</nav><main><h1>Sensor calibration</h1><p>Busy</p><h2>Log</h2><button>Refresh</button></main>';
  assert.throws(()=>checks.verifySet(singlePage(html).prototypeSet,()=>html.replace('Busy','Idle')),/控件.*设计评审/);
});

test('多词英文标题下的自由段落不能整体替换，原稿输出字段可以更新',()=>{
  const page='<nav>Home</nav><main><h1>System Overview</h1><p>Order processing</p><button>Refresh</button></main>';
  const set=singlePage(page).prototypeSet;
  assert.throws(()=>checks.verifySet(set,()=>page.replace('Order processing','Weather forecast')),/main\/p.*设计评审/);
  const output=page.replace('<p>','<output>').replace('</p>','</output>');
  checkBoth(output,'Order processing','Order completed');
  assert.throws(()=>checks.verifySet(set,()=>output),/历史入口.*设计评审/);
});

for(const [title,before,after,action,allow=false] of [
  ['业务中心','查看订单','查看天气','刷新'],
  ['业务中心','待确认','已降雨','刷新'],
  ['订单办理','待确认','已降雨','刷新'],
  ['System Overview','Queued','In London','Refresh'],
  ['业务中心','订单管理','天气预报','刷新'],
  ['系统管理','订单处理','明日天气晴。','刷新'],
  ['工作中心','订单处理','天气预报','刷新'],
  ['System Overview','Orders','Weather','Refresh'],
  ['System Overview','Orders','Weather forecast','Refresh'],
  ['订单办理','待确认','天气预报，明天有雨。','刷新'],
  ['订单办理','待确认','已通过','刷新',true],
  ['苗圃灌溉','缺水','供水正常','启动',true],
  ['Telescope scheduling','Queued','In progress','Refresh',true]
]){
  for(const channel of ['入口','清单']){
    test(['单段复验',channel,title,before,after].join(' '),()=>{
      const page='<nav>Home</nav><main><h1>'+title+'</h1><p>'+before+'</p><button>'+action+'</button></main>';
      assert.throws(()=>checkRevision(page,page.replace(before,after),channel),/第 1 处 main\/p.*设计评审/);
      if(allow){
        const declared=declareValues(page,before,after);
        checkRevision(declared,declared.replace('>'+before+'<','>'+after+'<'),channel);
      }
    });
  }
}

test('单段复验不能借用其他容器的操作或旧版宽松标记',()=>{
  const html='<nav>Home</nav><main><h1>订单办理</h1><p>待确认</p><div><button>刷新</button></div></main>';
  const set=singlePage(html).prototypeSet;
  set.shell.fields[0].value=true;
  assert.throws(()=>checks.verifySet(set,()=>html.replace('待确认','已通过')),/main\/p.*设计评审/);
  assert.throws(()=>checks.verifySet(set,()=>html.replace('待确认','天气预报')),/main\/p.*设计评审/);
});

// 同一份冻结原稿分别经过入口校验和重新计算摘要的清单校验。
function declareValues(page,before,...targets){
  return page.replace('>'+before+'<'," data-steer-values='"+JSON.stringify([before,...targets])+"'>"+before+'<');
}

function checkBoth(page,before,after,channel='入口'){
  const edit=html=>html.replace('>'+before+'<','>'+after+'<');
  assert.throws(()=>checkRevision(page,edit(page),channel),/设计评审/);
  const declared=declareValues(page,before,after);
  checkRevision(declared,edit(declared),channel);
}

function checkRevision(page,edited,channel){
  const repo=singlePage(page);
  if(channel==='入口')return checks.verifySet(repo.prototypeSet,()=>edited);
  const name=repo.prefix+'/'+repo.prototypeSet.entry;
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'single-page-')));
  mkdirSync(join(cwd,repo.prefix,'ui'),{recursive:true});
  writeFileSync(join(cwd,name),edited);
  checks.checkSets([repo],[{name,sha256:createHash('sha256').update(edited).digest('hex')}],cwd);
}

for(const channel of ['入口','清单']){
  test('冻结许可不能跨字段、扩大范围或由改稿自证 '+channel,()=>{
    const raw='<nav>Home</nav><main><h1>Lab</h1><p>Busy</p><p>Cold</p><button>Run</button></main>';
    const page=declareValues(declareValues(raw,'Busy','Idle'),'Cold','Warm');
    const edit=(html,value)=>html.replace('>Busy<','>'+value+'<');
    checkRevision(page,edit(page,'Idle'),channel);
    for(const value of ['Warm','Unknown','Idle!']){
      assert.throws(()=>checkRevision(page,edit(page,value),channel),/第 1 处 main\/p.*设计评审/);
    }
    assert.throws(()=>checkRevision(raw,edit(page,'Idle'),channel),/设计评审/);
    assert.throws(()=>checkRevision(page,edit(page.replace('"Idle"','"New"'),'New'),channel),/设计评审/);
    for(const change of ['Home','Lab','Run']){
      assert.throws(()=>checkRevision(page,edit(page,'Idle').replace(change,'Other'),channel),/设计评审/);
    }
  });
}

test('冻结许可要求输出字段指向本区具名控件',()=>{
  const page=declareValues('<nav>Home</nav><main><h1>Lab</h1><output for="run">Busy</output>'+
    '<button id="run">Run</button></main>','Busy','Idle');
  for(const channel of ['入口','清单']){
    for(const invalid of [page.replace('for="run"','for="other"'),page.replace('</main>','<button>Stop</button></main>')]){
      assert.throws(()=>checkRevision(invalid,invalid.replace('>Busy<','>Idle<'),channel),/控件.*设计评审/);
    }
  }
});

for(const channel of ['入口','清单']){
  const run='<button>Run</button>',stop='<button>Stop</button>';
  const nested='<button><span>Run</span></button>';
  const input='<input type="button" value="Stop">';
  for(const [label,controls,unique] of [
    ['两个直接文字按钮',run+stop,false],
    ['第二个按钮内嵌文字',run+'<button><span>Stop</span></button>',false],
    ['第一个按钮内嵌文字',nested+stop,false],
    ['两个按钮交换顺序',stop+nested,false],
    ['追加输入式按钮',run+input,false],
    ['输入式按钮在前',input+run,false],
    ['无文字按钮也占一个位置',run+'<button aria-label="Stop"></button>',false],
    ['只有空按钮','<button></button>',false],
    ['单按钮',run,true],
    ['单输入式按钮',input,true],
    ['单按钮内嵌文字',nested,true],
    ['单按钮文字分段','<button>R<span>u</span>n</button>',true],
  ]){
    test('按控件核对字段归属 '+channel+' '+label,()=>{
      const page=declareValues('<nav>Home</nav><main><h1>Lab</h1><p>Busy</p>'+controls+'</main>','Busy','Idle');
      const verify=()=>checkRevision(page,page.replace('>Busy<','>Idle<'),channel);
      if(unique)verify();
      else assert.throws(verify,/第 1 处 main\/p.*控件.*设计评审/);
    });
  }
}

for(const channel of ['入口','清单']){
  const run='<button>R<span>u</span>n</button>';
  const page=controls=>declareValues('<nav>Home</nav><main><h1>Lab</h1><p>Busy</p>'+controls+'</main>','Busy','Idle');
  for(const other of [
    '<span role="button" tabindex="0" onclick="stop()">Stop</span>',
    '<span role="button">Stop</span>',
    '<div onclick="stop()">Stop</div>',
    '<span onkeydown="stop()">Stop</span>',
    '<span tabindex="0">Stop</span>',
    '<x-action>Stop</x-action>',
    '<div data-action="stop">Stop</div>',
    '<textarea>Stop</textarea>',
    '<details><summary>Stop</summary></details>'
  ]){
    test('未知操作归属 '+channel+' '+other,()=>{
      for(const button of ['<button>Run</button>',run]){
        for(const controls of [button+other,other+button]){
          const original=page(controls);
          checkRevision(original,original,channel);
          assert.throws(()=>checkRevision(original,original.replace('>Busy<','>Idle<'),channel),
            /第 1 处 main\/p.*摘要.*控件.*设计评审/);
        }
      }
    });
  }
  test('未知操作归属 '+channel+' 隔离其他区域并保留静态文字',()=>{
    const original=page('<div><strong>Note</strong>'+run+'</div><section><x-action>Stop</x-action></section>');
    checkRevision(original,original.replace('>Busy<','>Idle<'),channel);
  });
}

for(const channel of ['入口','清单']){
  test('仅有自定义操作时仍定位变更 '+channel,()=>{
    const original=declareValues('<nav>Home</nav><main><h1>Lab</h1><p>Busy</p>'+
      '<x-action>Stop</x-action></main>','Busy','Idle');
    assert.throws(()=>checkRevision(original,original.replace('>Busy<','>Idle<'),channel),
      /第 1 处 main\/p.*摘要.*控件.*设计评审/);
  });
}

for(const channel of ['入口','清单']){
  for(const [anchor,linked] of [
    ['<a>说明</a>',false],
    ['<a id="info">说明</a>',false],
    ['<a title=\'see href="#info"\'>说明</a>',false],
    ['<a href=" ">说明</a>',false],
    ['<a href="#">说明</a>',false],
    ['<a href="" href="/help">说明</a>',false],
    ['<a href="javascript:void(0)">说明</a>',false],
    ['<a href="/help" onclick="return false">说明</a>',false],
    ['<a onclick="show()">说明</a>',false],
    ['<a href="#info">说明</a>',true],
    ["<a id='help' HREF='/help'><span>说明</span></a>",true],
    ['<a href=/help>说明</a>',true],
  ]){
    test('链接操作归属 '+channel+' '+anchor,()=>{
      const original=declareValues('<nav>首页</nav><main><h1>设备</h1><p>忙碌</p>'+anchor+'</main>','忙碌','空闲');
      checkRevision(original,original,channel);
      const verify=()=>checkRevision(original,original.replace('>忙碌<','>空闲<'),channel);
      if(linked)verify();
      else assert.throws(verify,/第 1 处 main\/p.*摘要 2e260a37cbd6 → dae661d17c2d.*控件.*设计评审/);
    });
  }
}

for(const channel of ['入口','清单']){
  for(const [control,named] of [
    ['<button hidden>检查</button>',false],
    ['<button disabled>检查</button>',false],
    ['<button inert>检查</button>',false],
    ['<button style="display:none">检查</button>',false],
    ['<button hidden><span>检查</span></button>',false],
    ['<button type="button" DISABLED="false">检查</button>',false],
    ['<button onclick="run()" aria-disabled="true">检查</button>',false],
    ['<button aria-hidden="true">检查</button>',false],
    ['<button data-action="unknown">检查</button>',false],
    ['<button><span hidden>检查</span></button>',false],
    ['<button disabled>停止</button><button>检查</button>',false],
    ['<button>检查</button><button disabled>停止</button>',false],
    ['<button>检查</button><aside><button hidden>停止</button></aside>',true],
    ['<button type="button" id="run" onclick="run()"><span>检查</span></button>',true],
    ['<a href="/help">&nbsp;</a>',false],
    ['<button>&#160;</button>',false],
    ['<button><span>&#xA0;</span></button>',false],
    ['<input type="button" value="&nbsp;">',false],
    ['<button>\u00a0</button>',false],
    ['<button>&Tab;&NewLine;&#x200B;&#32</button>',false],
    ['<button>&nbsp<span>&ZeroWidthSpace;</span></button>',false],
    ['<button>检查</button>',true],
    ['<button>&nbsp;<span>&#x68C0;&#26597;</span></button>',true],
    ['<input type="button" value="检查&nbsp;">',true],
    ['<a href="/help">说明</a>',true],
  ]){
    test('控件有效文字 '+channel+' '+control,()=>{
      const original=declareValues('<nav>首页</nav><main><h1>设备</h1><p>忙碌</p>'+control+'</main>','忙碌','空闲');
      checkRevision(original,original,channel);
      const verify=()=>checkRevision(original,original.replace('>忙碌<','>空闲<'),channel);
      if(named)verify();
      else assert.throws(verify,/第 1 处 main\/p.*摘要 2e260a37cbd6 → dae661d17c2d.*控件.*设计评审/);
    });
  }
}
