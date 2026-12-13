import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {maintainCodex,newer,rejectedBeforeWork,selectedCodex} from '../steer-engine-management/codex-update.mjs';

test('仅重试开始执行前明确的模型拒绝，不重复执行任何已有输出的任务',()=>{
  const rejected={type:'turn.failed',error:{message:'model_not_in_accessible_catalog'}};
  assert.ok(rejectedBeforeWork([{type:'thread.started'},{type:'turn.started'},rejected]));
  assert.equal(rejectedBeforeWork([{type:'turn.failed',error:{message:'rate_limit'}}]),false);
  for(const type of ['item.started','item.completed','turn.completed','unknown']){
    assert.equal(rejectedBeforeWork([{type},rejected]),false);
  }
});
test('升级不降级、不跨 Worker，隔离失败不启用，成功后复用且不重复下载',async t=>{
  assert.ok(newer('0.100.1','0.99.3'));
  assert.equal(newer('0.100.0','0.100.1'),false);
  assert.equal(newer('0.100.1-beta','0.100.0'),false);
  const home=mkdtempSync(join(tmpdir(),'steer-version-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  mkdirSync(join(home,'steer-node'));
  function fake(v){
    const root=join(home,'steer-tools','codex',v,'node_modules','.bin');
    mkdirSync(root,{recursive:true});
    const path=join(root,'codex');
    writeFileSync(path,'#!/bin/sh\necho codex-cli '+v+'\n',{mode:0o700});
    return path;
  }
  const runtime={home,codex:fake('800.0.0')};
  const next=fake('801.0.0');
  let calls=0;
  const download=async()=>{calls++;return next;};
  const maintain=verify=>maintainCodex(runtime,home,verify,()=>{},false,download);
  assert.equal(await maintain(()=>{throw Error('隔离检查拒绝');}),false);
  assert.equal(selectedCodex(runtime).codex,runtime.codex);
  rmSync(join(home,'steer-node','codex-update.json'));
  assert.ok(await maintain(r=>assert.equal(r.codex,next)));
  assert.equal(selectedCodex(runtime).codex,next);
  assert.equal(await maintain(()=>{}),false);
  assert.equal(calls,2);
  assert.equal(selectedCodex({...runtime,codex:fake('802.0.0')}).codex.endsWith('/802.0.0/node_modules/.bin/codex'),true);
});
