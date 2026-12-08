import assert from 'node:assert/strict';
import test from 'node:test';
import {mqttSettings} from '../steer-engine-management/reporter.mjs';
const base = {engineId:'2100000001820490493',clientId:'local-node',engineEpoch:'isolated',brokerAddress:'mqtt://127.0.0.1:1883'};

test('握手保持 MQTT 5 会话，状态只送往本引擎的上行主题', () => {
  const config = mqttSettings(base, {});
  assert.equal(config.topic, 'steer/v1/steer/engines/2100000001820490493/up/status');
  assert.equal(config.connectOptions.protocolVersion,5);
  assert.equal(config.connectOptions.clean,false);
  assert.equal(config.connectOptions.reconnectOnConnackError,true);
  assert.equal(config.connectOptions.properties.sessionExpiryInterval,86400);
});
test('拒绝远程明文、地址内嵌凭据、无证书的 TLS 和错误目标', () => {
  for (const changes of [{brokerAddress:'mqtt://example.org:1883'},{brokerAddress:'mqtts://name:secret@example.org:8883'},
    {brokerAddress:'mqtts://example.org:8883'}, {engineId:'+'}]) {
    assert.throws(() => mqttSettings({...base,...changes},{}));
  }
});

test('节点改用 WSS 时保留已登记身份，仅使用专属账号并校验服务器证书', () => {
  const env = {STEER_NODE_MQTT_BROKER_URI:'wss://broker.example:8443/mqtt',
    STEER_NODE_MQTT_USERNAME:'node-only',STEER_NODE_MQTT_PASSWORD:'fixture',
    STEER_NODE_CERT_FILE:'/does-not-exist', STEER_NODE_KEY_FILE:'/does-not-exist'};
  const settings = mqttSettings(base, env);
  assert.equal(settings.address, env.STEER_NODE_MQTT_BROKER_URI);
  assert.equal(settings.clientId, base.clientId);
  assert.equal(settings.engineEpoch, base.engineEpoch);
  assert.equal(settings.connectOptions.username, env.STEER_NODE_MQTT_USERNAME);
  assert.equal(settings.connectOptions.password, env.STEER_NODE_MQTT_PASSWORD);
  assert.equal(settings.connectOptions.rejectUnauthorized, true);
  for (const key of ['ca', 'cert', 'key']) assert.equal(settings.connectOptions[key], undefined);
  assert.throws(() => mqttSettings(base, {...env, STEER_NODE_MQTT_PASSWORD:''}));
  assert.throws(() => mqttSettings(base, {...env, STEER_NODE_MQTT_BROKER_URI:'ws://broker.example/mqtt'}));
  assert.throws(() => mqttSettings(base, {...env, STEER_NODE_MQTT_BROKER_URI:'wss://broker.example/other'}));
});

test('WSS 连接标识独立于已签发节点身份', () => {
  const wss = {...base,brokerAddress:'wss://broker.example:8443/mqtt'};
  const env = {STEER_NODE_MQTT_CLIENT_ID:'test-steer-autoloop-001',
    STEER_NODE_MQTT_USERNAME:'node-only',STEER_NODE_MQTT_PASSWORD:'fixture'};
  const settings = mqttSettings(wss, env);
  assert.equal(settings.connectOptions.clientId, 'test-steer-autoloop-001');
  assert.equal(settings.clientId, base.clientId);
  assert.equal(mqttSettings(base,env).connectOptions.clientId,base.clientId);
  assert.equal(mqttSettings(wss,{...env,STEER_NODE_MQTT_CLIENT_ID:undefined}).connectOptions.clientId,base.clientId);
  for (const id of ['lab-2-steer-autoloop-999', 'prod-steer-autoloop-1000'])
    assert.equal(mqttSettings(wss,{...env,STEER_NODE_MQTT_CLIENT_ID:id}).connectOptions.clientId,id);
  for (const invalid of ['', 'dev node', 'node/+', 'dev-steer-platform-001', 'test-steer-autoloop-000',
    'test-steer-autoloop-0001', 'Test-steer-autoloop-001','test-steer-autoloop-9223372036854775808',
    'x'.repeat(21)+'-steer-autoloop-001'])
    assert.throws(() => mqttSettings(wss,{...env,STEER_NODE_MQTT_CLIENT_ID:invalid}));
});
