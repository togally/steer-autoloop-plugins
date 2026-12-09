import assert from 'node:assert/strict';
import test from 'node:test';
import {enroll,parseEngineCode} from '../steer-engine-management/enroll.mjs';

const base = {brokerUri:'wss://broker.example.org:8443/mqtt',sessionId:'session-fixture',clientId:'engine-bootstrap',
  engineId:'1208',challenge:'signed-challenge',password:'fixture-password-12345678',
  expiresAt:new Date(Date.now()+60000).toISOString()};
const encode = patch => 'steer-engine-v1.' + Buffer.from(JSON.stringify({...base,...patch})).toString('base64url');

test('引擎接入只接受未过期的 TLS MQTT 专用接入码',async()=>{
  for (const brokerUri of ['https://example.org','mqtt://example.org:1883','mqtt://127.0.0.1',
    'wss://alice:password@example.org/mqtt','wss://example.org/proxy']) {
    await assert.rejects(enroll({code:encode({brokerUri})}),/Worker Broker 地址无效|TLS Broker/);
  }
  for (const patch of [{sessionId:'../other'},{clientId:'+'},{engineId:'0'},{challenge:''},{expiresAt:'2020-01-01'}]) {
    assert.throws(()=>parseEngineCode(encode(patch)),/无效或已过期/);
  }
  assert.equal(parseEngineCode(encode()).username,'steer-managed-engine-bootstrap');
});

test('旧明文接入码和空输入在读取文件或连接前均被拒绝',async()=>{
  for (const code of ['', 'fixture-legacy-code','steer-engine-v1.bad']) {
    await assert.rejects(enroll({code}),/接入码/);
  }
  await assert.rejects(enroll({code:encode(),switchFromEngineId:'1208'}),/切换或原位纳管目标/);
  await assert.rejects(enroll({code:encode(),switchFromEngineId:'1300',mode:'adopt'}),/切换或原位纳管目标/);
});
