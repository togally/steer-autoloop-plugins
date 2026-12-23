import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {dir} from '../steer-engine-management/lab/files.mjs';
import {checkRegression} from '../steer-engine-management/lab/regression.mjs';

test('同轮只改输入无法绕过旧失败，真实修复后双测通过，换轮不沿用旧预期',async t=>{
  const home=realpathSync.native(mkdtempSync(join(tmpdir(),'lab-regression-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const cwd=dir(join(home,'work')),root=dir(join(home,'input')),repo='example';
  const entry='src/test/java/SmokeTest.java';
  dir(join(root,'src/test/java'));
  let calls=0;
  const check=async({cwd})=>{
    ++calls;
    const product=readFileSync(join(cwd,'sample.txt'),'utf8');
    const input=readFileSync(join(cwd,entry),'utf8');
    if(input==='original'&&product==='broken')return {status:'fix',assertionFailed:true,summary:'状态码不同'};
    return {status:'pass',summary:'已通过'};
  };
  const run=input=>checkRegression({root,cwd,repo,input,signal:new AbortController().signal,check});
  writeFileSync(join(root,'sample.txt'),'broken');
  writeFileSync(join(root,entry),'original');
  assert.equal((await run(1)).status,'fix');
  writeFileSync(join(root,entry),'changed');
  assert.match((await run(1)).summary,/原失败用例仍未通过/);
  assert.equal(readFileSync(join(root,entry),'utf8'),'changed');
  writeFileSync(join(root,'sample.txt'),'fixed');
  assert.match((await run(1)).summary,/回放通过/);
  writeFileSync(join(root,'sample.txt'),'broken');
  assert.equal((await run(2)).status,'pass');
  assert.equal(calls,6);
});
