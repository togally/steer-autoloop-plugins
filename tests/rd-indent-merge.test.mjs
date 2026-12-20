import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,realpath,chmod} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {git} from '../steer-engine-management/development-github.mjs';
import {indentMerge} from '../steer-engine-management/rd-indent-merge.mjs';

const path='src/main/java/org/example/Job.java';
const line='        run();\n';
const base=[
  'class Job {','    void process() {','        setup();','        open();','        first();',
  '        run();','        next();','        save();','        close();','    }','}',''
].join('\n');
const task=base.replace(/^        /gm,'            ')
  .replace('        setup();','    try {\n            setup();')
  .replace('            close();','            close();\n        } finally { finish(); }');
const main=base.replace(line,line+'        check();\n');
const expected=task.replace(line,line+'        check();\n');

async function project(t,options={}){
  const root=await realpath(await mkdtemp(join(tmpdir(),'steer-indent-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const repo={meta:join(root,'metadata'),dir:join(root,'tree'),localSource:true,path:'example/code'};
  const run=(...args)=>git(repo,...args);
  await mkdir(repo.meta);await mkdir(repo.dir);
  await run('init','--quiet','--template=');
  const current=options.name||path;
  async function save(files,from){
    if(from)await run('read-tree',from);
    for(const [name,content] of Object.entries(files)){
      const file=join(repo.dir,name);
      await mkdir(dirname(file),{recursive:true});
      await writeFile(file,content);
      if(options.executable&&name===current)await chmod(file,0o755);
      await run('add','--',name);
    }
    return run('commit-tree',await run('write-tree'),...(from?['-p',from]:[]),'-m','fixture');
  }
  const ancestor=await save({[current]:options.ancestor??base,...options.old});
  repo.before=await save({[current]:options.task??task,'notes/task.md':'draft',...options.ours},ancestor);
  repo.base=await save({[current]:options.main??main,'notes/other.txt':'ready',...options.theirs},ancestor);
  return {repo,run,save};
}

test('缩进与新逻辑同时保留，无冲突文件按 Git 原样合并，不改变索引',async t=>{
  const {repo,run}=await project(t);
  const index=await run('write-tree');
  await assert.rejects(run('merge-tree','--write-tree',repo.before,repo.base));
  const tree=await indentMerge(repo,git);
  assert.equal(await run('cat-file','blob',tree+':'+path),expected.trimEnd());
  assert.equal(await run('cat-file','blob',tree+':notes/task.md'),'draft');
  assert.equal(await run('cat-file','blob',tree+':notes/other.txt'),'ready');
  assert.equal(await run('write-tree'),index);
});

test('拒绝同一语句的不同逻辑、方法内字符串空格、Unicode 转义及文本块内容变化',async t=>{
  const literal=source=>source.replace('first();','print("a b");');
  const text=source=>source.replace('setup();','String value = """').replace('close();','""";');
  const cases=[
    {main:main.replace('run();','execute();'),task:task.replace('run();','stop();')},
    {ancestor:literal(base),main:literal(main),task:literal(task).replace('a b','a  b')},
    {task:task.replace('setup();','setup(); // \\u000a')},
    {ancestor:text(base),main:text(main),task:text(task)}
  ];
  for(const options of cases){
    const {repo}=await project(t,options);
    await assert.rejects(indentMerge(repo,git),/不能证明/);
  }
});

test('不接收非 Java、可执行、超限文件、干净合并或过多冲突',async t=>{
  const prefix='// '+'x'.repeat(512*1024)+'\n';
  const more=body=>Object.fromEntries(['A','B','C','D'].map(name=>[name+'.java',body]));
  for(const options of [{name:'src/job.js'},{executable:true},{main:base},
    {ancestor:prefix+base,task:prefix+task,main:prefix+main},
    {old:more(base),ours:more(task),theirs:more(main)}]){
    const {repo}=await project(t,options);
    await assert.rejects(indentMerge(repo,git),/不能证明/);
  }
});

test('即使策略生成候选也要独立核对末尾空格、位置、任务逻辑及其他文件',async t=>{
  const padded=main.replace('check();','check();  ');
  const correct=expected.replace('check();','check();  ');
  const {repo,run,save}=await project(t,{main:padded});
  const inject=async (content,extra={})=>{
    const head=await save({[path]:content,'notes/other.txt':'ready',...extra},repo.before);
    const tree=await run('rev-parse',head+'^{tree}');
    return indentMerge(repo,(r,...args)=>args.includes('-Xignore-space-change')?tree+'\0':git(r,...args));
  };
  assert.match(await run('cat-file','blob',(await inject(correct))+':'+path),/check\(\);  \n/);
  await assert.rejects(inject(expected),/不能证明/);
  await assert.rejects(inject(task.replace('next();','next();\n        check();  ')),/不能证明/);
  await assert.rejects(inject(correct.replace('finish();','')),/不能证明/);
  await assert.rejects(inject(correct,{'notes/task.md':'incorrect'}),/不能证明/);
});

test('上下文重复时宁可拒绝也不推断应插入哪个位置',async t=>{
  const repeat=source=>source.replace('        setup();',
    '        open();\n        first();\n        run();\n        next();\n        save();\n        close();\n        setup();');
  const {repo}=await project(t,{ancestor:repeat(base),task:repeat(task),main:repeat(main)});
  await assert.rejects(indentMerge(repo,git),/不能证明/);
});

test('同一文件另有双方已做的相同修改时，按祖先位置和原文复核，仍不忽略文本块或候选差异',async t=>{
  const block=[
    'class Config {','    String label() {','        return """',
    '            SELECT order_id','            FROM inventory',
    '            ORDER BY created_at','            LIMIT 1','            """;',
    '    }','}',''
  ].join('\n');
  const current=block.replace('created_at','version');
  const {repo,run,save}=await project(t,{ancestor:block+base,task:current+task,main:current+main});
  const tree=await indentMerge(repo,git);
  assert.equal(await run('cat-file','blob',tree+':'+path),(current+expected).trimEnd());
  for(const value of [block,current.replace('ORDER BY','ORDER  BY'),current.replace('SELECT','  SELECT')]){
    const head=await save({[path]:value+expected,'notes/other.txt':'ready'},repo.before);
    const wrong=await run('rev-parse',head+'^{tree}');
    await assert.rejects(indentMerge(repo,(r,...args)=>args.includes('-Xignore-space-change')?wrong+'\0':git(r,...args)),/不能证明/);
  }
  for(const source of [block,current.replace('ORDER BY','ORDER  BY'),current.replace('inventory','orders')]){
    const changed=await project(t,{ancestor:block+base,task:source+task,main:current+main});
    await assert.rejects(indentMerge(changed.repo,git),/不能证明/);
  }
});

test('独立位置已同步的导入增删无需人工合并，但移动或改写不算共同改动',async t=>{
  const before=['// Example','package demo;','','import a.Order;','import a.Line;','import a.Store;','import a.Check;','','// Begin',''].join('\n');
  const after=before.replace('import a.Line;','import a.Detail;\nimport a.Line;');
  for(const [previous,shared] of [[before,after],[after,before]]){
    const {repo,run}=await project(t,{ancestor:previous+base,main:shared+main,task:shared+task});
    const tree=await indentMerge(repo,git);
    assert.equal(await run('cat-file','blob',tree+':'+path),(shared+expected).trimEnd());
  }
  const alternate=after.replace('import a.Detail;','import a.Alternative;');
  const {repo}=await project(t,{ancestor:before+base,main:after+main,task:alternate+task});
  await assert.rejects(indentMerge(repo,git),/不能证明/);
});
