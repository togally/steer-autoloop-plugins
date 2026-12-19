import {test} from 'node:test';
import assert from 'node:assert/strict';
import {migrationConflict} from '../steer-engine-management/rd-migrations.mjs';

const dir='src/main/resources/steer-migration/';
const main=[dir+'V76__current.sql',dir+'V77__next.sql'];
const repo={migrationBase:'a'.repeat(40),migrationFiles:main};
const run=(...names)=>migrationConflict(repo,new Map(names.map(n=>[dir+n,'hash'])),new AbortController().signal);

test('同一路径不冲突，新增同号和等价版本合并报告，不混入测试脚本和其他目录',async()=>{
  assert.equal(await run('V76__current.sql','V78__pending.sql'),undefined);
  const result=await run('V076__pending.sql','V77_0__other.sql','V78__a.sql','V78__b.sql','R__seed.sql');
  assert.equal(result.code,'MIGRATION');
  assert.match(result.summary,/V76、V77、V78/);
  assert.match(result.summary,/尚未应用/);
  assert.doesNotMatch(result.summary,/other|pending/);
  assert.equal(await migrationConflict(repo,new Map([['src/main/resources/db/migration/V76__unrelated.sql','hash']])),undefined);
});

test('无新策略时不访问基准，版本无效拒绝继续',async()=>{
  const input=new Map([[dir+'V76__pending.sql','hash']]);
  assert.equal(await migrationConflict({},input),undefined);
  await assert.rejects(migrationConflict({migrationBase:'untrusted'},input));
});

test('同一迁移根的子目录共享版本号，嵌套目录和等价编号不能漏检',async()=>{
  assert.equal((await run('orders/V077_0__changed.sql')).code,'MIGRATION');
  assert.equal((await run('a/b/V78__one.sql','c/V78.0__two.sql')).code,'MIGRATION');
  assert.equal(await run('orders/V78__new.sql','orders/R__refresh.sql'),undefined);
});

test('两次开发推送按仓库串行，异常后释放，取消排队不会抢先推送，无关仓库不占用',async()=>{
  const {serialPublish}=await import('../steer-engine-management/rd-migrations.mjs');
  const project={path:'example/app',ref:'refs/heads/steer/11111111-1111-1111-1111-111111111111/code',
    migrationBase:'a'.repeat(40),kind:'code',url:'fixture',before:'b',after:'c'};
  const controller=new AbortController(),order=[];
  const first=serialPublish([project],null,async()=>{order.push(1);await hold;throw Error('stop');});
  let finish;
  const hold=new Promise(resolve=>{finish=resolve;});
  const cancelled=serialPublish([project],controller.signal,()=>order.push(2));
  controller.abort();
  const last=serialPublish([{...project,path:'Example/App'}],null,()=>order.push(3));
  await serialPublish([{...project,path:'example/other'}],null,()=>order.push(4));
  assert.deepEqual(order,[1,4]);
  finish();
  await Promise.all([assert.rejects(first,/stop/),assert.rejects(cancelled,/abort/i),last]);
  assert.deepEqual(order,[1,4,3]);
});
