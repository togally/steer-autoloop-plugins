import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {swiftCache,NetworkFailure,pushWithReadback} from '../steer-engine-management/delivery-recovery.mjs';

test('只识别缓存路径下的编译器文件，保留同目录源码、伪装和链接',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-modules-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'app/cache/ABCD123'),{recursive:true});
  const bytes=Buffer.alloc(128);
  bytes.writeUInt32BE(0xe29ca80e);
  for(const name of ['app/cache/UI-ABCDEF.swiftmodule','app/cache/Extra.swift','app/UI-ABCDEF.swiftmodule']){
    writeFileSync(join(root,name),bytes);
    assert.equal(await swiftCache(root,name),name==='app/cache/UI-ABCDEF.swiftmodule');
  }
  symlinkSync('UI-ABCDEF.swiftmodule',join(root,'app/cache/L-ABCDEF.swiftmodule'));
  assert.equal(await swiftCache(root,'app/cache/L-ABCDEF.swiftmodule'),false);
  bytes.writeUInt32BE(0xcffaedfe);
  const path='app/cache/ABCD123/UI-A012345.pcm';
  writeFileSync(join(root,path),bytes);
  assert.equal(await swiftCache(root,path),false);
  bytes.write('__clangast',64);
  writeFileSync(join(root,path),bytes);
  assert.equal(await swiftCache(root,path),true);
  writeFileSync(join(root,'app/cache/modules.timestamp'),'unverified');
  assert.equal(await swiftCache(root,'app/cache/modules.timestamp'),false);
});

test('推送丢包先读远端，外部提交、非网络错误和取消立即停止',async()=>{
  const repo={before:'a',remote:'a',after:'b'};
  let head='a',calls=0;
  const read=async()=>head;
  const push=async()=>{calls++;head='b';throw new NetworkFailure();};
  assert.equal(await pushWithReadback(repo,read,push),1);
  assert.equal(calls,1);
  head='c';
  await assert.rejects(pushWithReadback(repo,read,push),/远端/);
  head='a';
  await assert.rejects(pushWithReadback(repo,read,async()=>{throw Error('拒绝')}),/拒绝/);
  await assert.rejects(pushWithReadback(repo,read,push,AbortSignal.abort()),/abort/i);
  assert.equal(calls,1);
  let tries=0;
  await assert.rejects(pushWithReadback(repo,async()=>{tries++;throw new NetworkFailure()},push),NetworkFailure);
  assert.equal(tries,3);
});
