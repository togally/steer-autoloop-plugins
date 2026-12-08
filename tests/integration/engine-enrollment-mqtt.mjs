// 使用真实 MQTT 5/TLS、真实 CSR 和持久申请，对端签发服务为隔离测试夹具。
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createHash,X509Certificate} from 'node:crypto';
import {once} from 'node:events';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {enroll} from '../../steer-engine-management/enroll.mjs';
import {mqttSettings} from '../../steer-engine-management/reporter.mjs';

const [fixture,brokerUri] = process.argv.slice(2);
if (!fixture || !brokerUri) throw new Error('请提供 Broker 夹具目录和 TLS 地址');
const mqtt = createRequire(new URL('../../steer-engine-management/package.json',import.meta.url))('mqtt');
const appHome = join(fixture,'app');
const brokerCa = join(fixture,'broker.crt');
const brokerKey = join(fixture,'broker.key');
const bootstrapPassword = 'isolated-bootstrap-fixture-strong-password';
const makeContext = (name,engineId,number) => ({
  name,engineId,number,challenge:'fixture-challenge-'+name,sessionId:'session-'+name,
  bootstrapClientId:'bootstrap-engine-'+name,clientId:'test-steer-autoloop-'+number,
  engineEpoch:'fixture-engine-'+name,home:join(fixture,'home-'+name),
});
const modes = [makeContext('new','991','501'),makeContext('adopt','992','502'),
  makeContext('switch','993','503'),makeContext('replace','991','504')];
const brokerOptions = {protocolVersion:5,reconnectPeriod:0,connectTimeout:5000,ca:readFileSync(brokerCa)};
const platform = await mqtt.connectAsync(brokerUri,{...brokerOptions,clientId:'fixture-issuer',username:'fixture-issuer',password:'issuer-fixture'});
const errors = [];
platform.on('error',()=>{});
const messages = new Map();
const responseTopics = new Map(modes.map(mode=>['steer/v1/steer/engines/bootstrap/'+mode.sessionId+'/up',mode]));
const requested = Promise.withResolvers();

function code(mode) {
  return 'steer-engine-v1.'+Buffer.from(JSON.stringify({
    brokerUri,clientId:mode.bootstrapClientId,sessionId:mode.sessionId,engineId:mode.engineId,challenge:mode.challenge,
    password:bootstrapPassword,expiresAt:new Date(Date.now()+90000).toISOString(),
  })).toString('base64url');
}

function sign(mode,request) {
  const csr = join(fixture,mode.name+'.der');
  const cert = join(fixture,mode.name+'.crt');
  writeFileSync(csr,Buffer.from(request.publicKeyRequest,'base64'));
  const subject = execFileSync('openssl',['req','-in',csr,'-inform','DER','-noout','-subject','-nameopt','RFC2253'],{encoding:'utf8'}).trim();
  assert.equal(subject,'subject=CN='+createHash('sha256').update(mode.challenge).digest('hex'));
  execFileSync('openssl',['x509','-req','-in',csr,'-inform','DER','-CA',brokerCa,'-CAkey',brokerKey,
    '-set_serial',String(100+Number(mode.number)),'-days','2','-subj','/CN='+mode.clientId,'-out',cert],{stdio:'ignore'});
  return readFileSync(cert,'utf8');
}

try {
  mkdirSync(join(appHome,'host'),{recursive:true});
  writeFileSync(join(appHome,'host/version.ts'),'export const versionName = () => "integration-native-engine";\n');
  platform.on('message',async(topic,bytes,packet)=>{
    const mode = responseTopics.get(topic);
    if (!mode) return;
    try {
      const request = JSON.parse(bytes);
      assert.equal(packet.retain,false);
      assert.equal(bytes.includes(bootstrapPassword),false);
      const previous = messages.get(mode.name);
      let response;
      if (request.type === 'ENROLL') {
        assert.equal(request.engineVersion,'integration-native-engine');
        assert.ok(request.nodeVersion);
        if (mode.name === 'adopt') assert.equal(request.previousCertificate,mode.previousCertificate);
        else assert.equal(request.previousCertificate,undefined);
        assert.equal(request.switchFromEngineId,mode.name === 'switch' ? '990' : undefined);
        if (previous) assert.deepEqual(request,previous);
        messages.set(mode.name,request);
        if (mode.name === 'new' && !previous) {
          // 模拟引擎进程在平台收到申请后退出，没有收到任何应答。
          requested.resolve();
          return;
        }
        response = {status:'PENDING'};
      } else {
        assert.equal(request.type,'STATUS');
        assert.equal(request.requestId,previous.requestId);
        response = {status:'COMPLETED',connection:{engineId:mode.engineId,clientId:mode.clientId,
          engineEpoch:mode.engineEpoch,brokerUri,caRef:'fixture-ca',identityRevision:1,
          mqttUsername:'steer-managed-'+mode.clientId,certificate:sign(mode,previous)}};
      }
      await platform.publishAsync(topic.slice(0,-'/up'.length)+'/down',
        JSON.stringify({schemaVersion:1,type:'ENROLLMENT',requestId:request.requestId,...response}),{qos:1,retain:false});
    } catch (error) {errors.push(error);}
  });
  await platform.subscribeAsync([...responseTopics.keys()],{qos:1});
  const [fresh,adopt,change,replace] = modes;
  const freshCode = code(fresh);
  const entry = resolve(new URL('../../steer-engine-management/enroll.mjs',import.meta.url).pathname);
  const processBeforeReply = spawn(process.execPath,[entry,'--broker-ca',brokerCa,'--app-home',appHome],{
    env:{...process.env,AGENT_AUTOLOOP_HOME:fresh.home},stdio:['pipe','ignore','inherit'],
  });
  processBeforeReply.stdin.end(freshCode+'\n');
  const exited = once(processBeforeReply,'exit');
  let deadline;
  try {
    await Promise.race([requested.promise,new Promise((_,reject)=>{
      deadline=setTimeout(()=>reject(new Error('首次 MQTT 领证请求未收到')),20000);
    })]);
  } finally {
    clearTimeout(deadline);
    processBeforeReply.kill('SIGKILL');
    await exited;
  }
  assert.equal(existsSync(join(fresh.home,'steer-node/identity.json')),false);
  assert.equal(await enroll({home:fresh.home,code:freshCode,brokerCa,appHome}),fresh.engineId);
  assert.equal(await enroll({home:fresh.home,code:freshCode,brokerCa,appHome}),fresh.engineId);

  const oldDir = join(adopt.home,'steer-node');
  mkdirSync(oldDir,{recursive:true});
  const oldCertFile = join(oldDir,'legacy.crt');
  const oldKeyFile = join(oldDir,'legacy.key');
  execFileSync('openssl',['req','-new','-x509','-newkey','rsa:2048','-nodes','-days','2','-subj','/CN=legacy-engine',
    '-out',oldCertFile,'-keyout',oldKeyFile],{stdio:'ignore'});
  adopt.previousCertificate = readFileSync(oldCertFile,'utf8');
  writeFileSync(join(oldDir,'identity.json'),JSON.stringify({engineId:adopt.engineId,clientId:'legacy-engine',
    certFile:oldCertFile,keyFile:oldKeyFile}));
  assert.equal(await enroll({home:adopt.home,code:code(adopt),brokerCa,appHome,mode:'adopt'}),adopt.engineId);
  assert.equal(await enroll({home:change.home,code:code(change),brokerCa,appHome,switchFromEngineId:'990'}),change.engineId);
  assert.equal(await enroll({home:replace.home,code:code(replace),brokerCa,appHome}),fresh.engineId);
  assert.notEqual(messages.get('new').publicKeyRequest,messages.get('replace').publicKeyRequest);
  assert.deepEqual(errors,[]);

  for (const mode of modes) {
    const installed = JSON.parse(readFileSync(join(mode.home,'steer-node/identity.json')));
    assert.equal(installed.engineId,mode.engineId);
    assert.equal(installed.clientId,mode.clientId);
    const cert = new X509Certificate(readFileSync(installed.certFile));
    assert.equal(cert.subject,'CN='+mode.clientId);
    if (mode.name === 'adopt') assert.deepEqual(readFileSync(installed.keyFile),readFileSync(oldKeyFile));
    const settings = mqttSettings(installed,{STEER_NODE_MQTT_BROKER_URI:installed.brokerAddress,
      STEER_NODE_MQTT_USERNAME:installed.mqtt.username,STEER_NODE_MQTT_PASSWORD:installed.mqtt.password,
      STEER_NODE_CA_FILE:installed.caFile,STEER_NODE_CERT_FILE:installed.certFile,STEER_NODE_KEY_FILE:installed.keyFile});
    const formal = await mqtt.connectAsync(settings.address,{...settings.connectOptions,reconnectPeriod:0});
    try {
      await formal.publishAsync(settings.topic,JSON.stringify({fixture:'enrollment-confirmed'}),{qos:1});
      await assert.rejects(formal.publishAsync('steer/v1/steer/engines/bootstrap/'+mode.sessionId+'/up','{}',{qos:1}));
    } finally {await formal.endAsync(true);}
  }
  console.log('引擎 MQTT 领证通过：中断续领复用 CSR 和请求号、同机旧证书纳管、切换目标、换机使用新 CSR、正式 Broker 身份及 ACL。');
} finally {
  await platform.endAsync(true);
}
