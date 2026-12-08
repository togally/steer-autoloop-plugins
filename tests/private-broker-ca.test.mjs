import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {mqttSettings} from '../steer-engine-management/reporter.mjs';

const require = createRequire(new URL('../steer-engine-management/package.json',import.meta.url));
const mqtt = require('mqtt');
const {WebSocketServer} = createRequire(require.resolve('mqtt'))('ws');

test('WSS 默认拒绝私有证书，指定 Broker CA 后完成真实 MQTT 5 握手', async t => {
  const dir = mkdtempSync(join(tmpdir(),'steer-wss-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const key=join(dir,'test.key'), cert=join(dir,'test.crt'), conf=join(dir,'openssl.cnf');
  writeFileSync(conf,'[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\n');
  execFileSync('openssl',['req','-new','-x509','-nodes','-newkey','rsa:2048','-config',conf,
    '-days','1','-keyout',key,'-out',cert],{stdio:'ignore'});
  const server=createServer({cert:readFileSync(cert),key:readFileSync(key)});
  const ws=new WebSocketServer({server,path:'/mqtt'});
  ws.on('connection',socket=>socket.once('message',()=>socket.send(Buffer.from([0x20,3,0,0,0]))));
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>{ws.close();server.close();});
  const identity={engineId:'10',clientId:'node',engineEpoch:'test',brokerAddress:'wss://127.0.0.1:'+server.address().port+'/mqtt'};
  const env={STEER_NODE_MQTT_USERNAME:'node',STEER_NODE_MQTT_PASSWORD:'fixture'};
  function connect(settings) {
    const {address,connectOptions}=mqttSettings(identity,settings);
    return mqtt.connectAsync(address,{...connectOptions,reconnectPeriod:0,connectTimeout:2500});
  }
  await assert.rejects(connect(env));
  const client=await connect({...env,STEER_NODE_CA_FILE:cert});
  assert.equal(client.connected,true);
  await client.endAsync(true);
});
