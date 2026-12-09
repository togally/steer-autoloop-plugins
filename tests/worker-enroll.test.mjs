import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {defaultWorker,enrollWorker} from '../steer-engine-management/worker-enroll.mjs';
import {workerTopics} from '../steer-engine-management/worker-mqtt-transport.mjs';

const entry = fileURLToPath(new URL('../steer-engine-management/worker-enroll.mjs',import.meta.url));
const code = 'steer-worker-v1.' + Buffer.from(JSON.stringify({
  brokerUri:'mqtt://127.0.0.1:1',sessionId:'session-test',clientId:'bootstrap-test',password:'fixture-password-only',
  expiresAt:new Date(Date.now()+60000).toISOString(),
})).toString('base64url');

function isolatedHome(t) {
  const home = mkdtempSync(join(tmpdir(),'steer-worker-id-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  return home;
}

test('默认 Worker ID 清理主机名并保留 local 部分',()=>{
  const cases = [
    ['jiaZhiWeiDeMacBook-Pro-2.local','jiazhiweidemacbook-pro-2-local'],
    ['--Mac 米_2.Example--','mac-2-example'],
    ['123-Mac','worker-123-mac'],
    ['---中文---','worker'],
    ['A'.repeat(190),'a'.repeat(160)],
  ];
  for (const [host,expected] of cases) assert.equal(defaultWorker(host),expected);
});

test('在读取接入码或建立会话前拒绝显式无效 Worker ID',async t=>{
  const home = isolatedHome(t);
  for (const name of ['', 'Mac', 'mac.local', 'mac_book', 'mac:book', 'mac@book', '1mac', 'mac ', 'a'.repeat(161)]) {
    await assert.rejects(enrollWorker({home,code:'invalid code',name}),/Worker ID 须以小写字母开头/);
  }
  const result = spawnSync(process.execPath,[entry,'--name=mac.local'],{
    env:{...process.env,AGENT_AUTOLOOP_HOME:home},input:'',encoding:'utf8',timeout:5000,
  });
  assert.equal(result.status,1);
  assert.match(result.stderr,/Worker ID 须以小写字母开头/);
  assert.equal(existsSync(join(home,'steer-node')),false);
});

test('已登记的历史 Worker 身份可继续使用，接入不改写原配置',async t=>{
  const home = isolatedHome(t);
  const path = join(home,'config.json');
  const workerKey = 'mac.local';
  const config = JSON.stringify({worker:{name:workerKey,key:'a'.repeat(43)},steerMqtt:{workerKey,engineId:'42'}});
  writeFileSync(path,config);
  assert.deepEqual(await enrollWorker({home,code,engine:'42'}),{workerKey,engineId:'42',resumed:true});
  assert.match(workerTopics('42',workerKey).up,/\/mac\.local\/up\/runtime$/);
  const status = spawnSync(process.execPath,[entry,'--status'],{
    env:{...process.env,AGENT_AUTOLOOP_HOME:home},encoding:'utf8',timeout:5000,
  });
  assert.equal(status.status,0);
  assert.deepEqual(JSON.parse(status.stdout),{workerKey,engineId:'42',transport:'mqtt',authenticated:false});
  assert.equal(readFileSync(path,'utf8'),config);
});

test('已有原生身份的 Worker 登记时不能用新 ID 覆盖',async t=>{
  const home = isolatedHome(t);
  const path = join(home,'config.json');
  const config = JSON.stringify({worker:{name:'mac.local',key:'a'.repeat(43)}});
  writeFileSync(path,config);
  await assert.rejects(enrollWorker({home,code}),/用于登记的现有 Worker ID/);
  await assert.rejects(enrollWorker({home,code,name:'mac-local'}),/现有 Worker 身份无效或请求改名/);
  assert.equal(readFileSync(path,'utf8'),config);
});
