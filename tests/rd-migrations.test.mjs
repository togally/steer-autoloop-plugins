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
