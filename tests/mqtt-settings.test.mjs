import assert from 'node:assert/strict';
import test from 'node:test';
import {mqttSettings} from '../steer-engine-management/reporter.mjs';
const base = {engineId:'2100000001820490493',clientId:'local-node',engineEpoch:'isolated',brokerAddress:'mqtt://127.0.0.1:1883'};

test('握手保持 MQTT 5 会话，状态只送往本引擎的上行主题', () => {
  const config = mqttSettings(base, {});
  assert.equal(config.topic, 'steer/v1/steer/engines/2100000001820490493/up/status');
  assert.equal(config.connectOptions.protocolVersion,5);
  assert.equal(config.connectOptions.clean,false);
  assert.equal(config.connectOptions.properties.sessionExpiryInterval,86400);
});
test('拒绝远程明文、地址内嵌凭据、无证书的 TLS 和错误目标', () => {
  for (const changes of [{brokerAddress:'mqtt://example.org:1883'},{brokerAddress:'mqtts://name:secret@example.org:8883'},
    {brokerAddress:'mqtts://example.org:8883'}, {engineId:'+'}]) {
    assert.throws(() => mqttSettings({...base,...changes},{}));
  }
});
