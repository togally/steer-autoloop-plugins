// 原生 entry 只在整个准备阶段结束后才落盘。升级和断线重领都不能把这段空隙当空闲。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {preparationGate} from '../steer-engine-management/worker-preparation.mjs';

const work=(claim='one')=>({path:'/v1/work?claim='+claim+'&running=19&capacity=1&wait=50'});
const job={run:42,attempt:1,token:'private'};
function setup(t){
  const home=mkdtempSync(join(tmpdir(),'steer-preparing-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const node=join(home,'steer-node'),lock=join(node,'upgrade.lock'),dir=join(node,'worker-preparing');
  mkdirSync(node);
  const marks=()=>readdirSync(dir).map(name=>JSON.parse(readFileSync(join(dir,name),'utf8')));
  return {home,lock,marks,gate:preparationGate(home)};
}

test('发出领取前登记。升级中只报心跳，已领取的任务交给原生 entry 前始终可见',t=>{
  const {home,lock,marks,gate}=setup(t);
  const poll=gate.begin(work());
  assert.equal(marks().length,1);
  assert.equal(marks()[0].run,null);
  mkdirSync(lock);
  poll.claimed(job);
  poll.end();
  const [mark]=marks();
  assert.deepEqual(Object.keys(mark).sort(),['pid','run','start']);
  assert.equal(mark.run,42);
  assert.equal(mark.pid,process.pid);
  const packet=work('two');
  assert.equal(gate.begin(packet),null);
  const query=new URLSearchParams(packet.path.split('?')[1]);
  assert.equal(query.get('capacity'),'0');
  assert.equal(query.get('running'),'19');
  assert.equal(marks().length,1);
  const dir=join(home,'worker','runs','42-1');
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'entry.json'),'{}');
  assert.equal(gate.begin(work('two')),null);
  assert.deepEqual(marks(),[]);
});

test('领取超时保留忙标志。同一 claim 再领不重复准备，过期凭据不能解除新轮保护',t=>{
  const {gate,marks}=setup(t);
  const first=gate.begin(work());
  first.claimed(job);
  assert.throws(()=>gate.begin(work()));
  first.end();
  assert.equal(marks().length,1);
  const next=gate.begin(work());
  next.claimed({...job,token:'replacement'});
  next.end();
  assert.equal(marks().length,1);
  gate.settled(job.run,job.token);
  assert.equal(marks().length,1);
  gate.settled(job.run,'replacement');
  assert.deepEqual(marks(),[]);
});

test('空领取和已确认的准备失败可释放。心跳不建标志，失败或接单不明不放开',t=>{
  const {gate,marks}=setup(t);
  gate.begin(work()).end();
  assert.equal(gate.begin({path:'/v1/work?capacity=0&running=1&claim=one'}),null);
  assert.equal(marks().length,1);
  const again=gate.begin(work());
  again.release();
  again.end();
  assert.deepEqual(marks(),[]);
  const poll=gate.begin(work());
  poll.claimed(job);
  poll.release();
  poll.end();
  assert.deepEqual(marks(),[]);
});

test('重启时回收已停止的占用，未退完的准备和其他活动进程不提前清理',t=>{
  const {home,gate,marks}=setup(t);
  const poll=gate.begin(work());
  poll.claimed(job);
  gate.close();
  assert.equal(marks().length,1);
  poll.end();
  assert.deepEqual(marks(),[]);
  const dir=join(home,'steer-node','worker-preparing');
  const mark=pid=>writeFileSync(join(dir,pid+'-66a04d86-539b-4610-af39-e494e316dabf.json'),JSON.stringify({pid}));
  mark(process.pid);
  mark(2147483647);
  const next=preparationGate(home);
  assert.deepEqual(marks(),[{pid:process.pid}]);
  next.begin(work()).end();
  next.close();
  assert.deepEqual(marks(),[{pid:process.pid}]);
});
