import {createHash,createHmac,createPrivateKey,randomUUID,X509Certificate} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {chmodSync,existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {readCode} from './code-input.mjs';
import {brokerEndpoint,ENGINE_ID,requestClient,UUID} from './worker-mqtt-transport.mjs';
import plugin from './package.json' with {type:'json'};

const PREFIX = 'steer-engine-v1.';
const SESSION = /^[A-Za-z0-9_-]{1,128}$/;
const EPOCH = /^[A-Za-z0-9_.:@-]{1,160}$/;
const ROOT = 'steer/v1/steer/engines/bootstrap/';
const digest = value=>createHash('sha256').update(value).digest('hex');

export function parseEngineCode(code) {
  if (typeof code !== 'string' || !code.startsWith(PREFIX) || code.length > 8192 ||
      !/^[A-Za-z0-9_-]+$/.test(code.slice(PREFIX.length))) throw new Error('请输入引擎专用 MQTT 接入码');
  let data;
  try {data = JSON.parse(Buffer.from(code.slice(PREFIX.length),'base64url'));}
  catch {throw new Error('引擎 MQTT 接入码格式无效');}
  const {brokerUri,sessionId,clientId,password,expiresAt,engineId,challenge} = data ?? {};
  if (typeof sessionId !== 'string' || !SESSION.test(sessionId) || typeof clientId !== 'string' ||
      !SESSION.test(clientId) || typeof password !== 'string' || password.length < 16 || password.length > 256 ||
      typeof challenge !== 'string' || !challenge || challenge.length > 256 ||
      typeof engineId !== 'string' || !ENGINE_ID.test(engineId) || BigInt(engineId)>9223372036854775807n ||
      typeof brokerUri !== 'string' || !(Date.parse(expiresAt) > Date.now())) {
    throw new Error('引擎 MQTT 接入码无效或已过期');
  }
  const address = brokerEndpoint(brokerUri);
  if (!['wss:','mqtts:'].includes(new URL(address).protocol)) throw new Error('引擎领证需要 TLS Broker');
  return {brokerUri:address,sessionId,clientId,password,expiresAt,engineId,challenge,username:'steer-managed-'+clientId};
}

function protectedWrite(file, value) {
  const staged = file + '.' + randomUUID() + '.tmp';
  writeFileSync(staged,value,{mode:0o600,flag:'wx'});
  renameSync(staged,file);
}

function prepareAttempt({dir,bootstrap,code,previous,switchFromEngineId,engineVersion}) {
  const attempt = join(dir,bootstrap.sessionId);
  mkdirSync(attempt,{recursive:true,mode:0o700});
  const record = join(attempt,'request.json');
  const key = previous?.keyFile || join(attempt,'node.key');
  const oldCertificate = previous ? readFileSync(previous.certFile,'utf8') : undefined;
  const fingerprint = digest(JSON.stringify([digest(code),switchFromEngineId,oldCertificate && digest(oldCertificate)]));
  if (existsSync(record)) {
    const pending = JSON.parse(readFileSync(record,'utf8'));
    if (pending.fingerprint !== fingerprint || !UUID.test(pending.request?.requestId ?? '')) {
      throw new Error('引擎重复领证的接入码或已有身份不匹配');
    }
    return {key,request:pending.request};
  }
  const csr = join(attempt,'request.der');
  const keyArgs = previous ? ['-key',key] : ['-newkey','rsa:3072','-nodes','-keyout',key];
  execFileSync('openssl',['req','-new',...keyArgs,'-sha256','-subj','/CN='+digest(bootstrap.challenge),
    '-outform','DER','-out',csr],{stdio:'ignore'});
  if (!previous) chmodSync(key,0o600);
  const request = {type:'ENROLL',requestId:randomUUID(),publicKeyRequest:readFileSync(csr).toString('base64'),
    nodeVersion:plugin.version,engineVersion,
    ...(switchFromEngineId && {switchFromEngineId}),...(oldCertificate && {previousCertificate:oldCertificate})};
  protectedWrite(record,JSON.stringify({fingerprint,request})+'\n');
  return {key,request};
}

async function requestCertificate(bootstrap,request) {
  const base = ROOT + bootstrap.sessionId;
  const rpc = requestClient(bootstrap,{up:base+'/up',down:base+'/down'});
  const deadline = Math.min(Date.parse(bootstrap.expiresAt),Date.now()+120000);
  async function exchange(message) {
    while (Date.now() < deadline) {
      const response = await rpc.request(message);
      if (response?.type === 'ENROLLMENT') return response;
      await delay(300);
    }
    throw new Error('引擎 MQTT 领证超时，请保留本机状态并用原码重试');
  }
  try {
    let response = await exchange(request);
    while (response.status === 'PENDING' && Date.now() < deadline) {
      await delay(600);
      response = await exchange({type:'STATUS',requestId:request.requestId});
    }
    if (response.status !== 'COMPLETED') {
      const reason = /^[A-Z0-9_]{1,80}$/.test(response.reasonCode ?? '') ? response.reasonCode : '请核对签发记录';
      throw new Error('引擎 MQTT 领证未完成（'+reason+'）');
    }
    return response.connection ?? {};
  } finally {rpc.stop();}
}

export async function enroll({brokerCa,home,appHome,code,switchFromEngineId,mode='new'}) {
  const bootstrap = parseEngineCode(code);
  if (!['new','adopt'].includes(mode) || (mode === 'adopt' && switchFromEngineId) ||
      (switchFromEngineId && (!ENGINE_ID.test(switchFromEngineId) || switchFromEngineId === bootstrap.engineId))) {
    throw new Error('引擎切换或原位纳管目标无效');
  }
  if (brokerCa) bootstrap.caFile = resolve(brokerCa);
  const ca = bootstrap.caFile && readFileSync(bootstrap.caFile);
  if (ca) new X509Certificate(ca);
  mkdirSync(home,{recursive:true,mode:0o700});
  // 持久申请独立于活跃身份目录，切换恢复原节点时仍能用原接入码、旧请求号重试。
  const pendingDir = join(home,'.steer-engine-enroll');
  mkdirSync(pendingDir,{recursive:true,mode:0o700});
  const lockFile = join(pendingDir,'lock.db');
  const lock = new DatabaseSync(lockFile);
  chmodSync(lockFile,0o600);
  try {
    lock.exec('BEGIN EXCLUSIVE');
    const dir = join(home,'steer-node');
    mkdirSync(dir,{recursive:true,mode:0o700});
    const manifest = join(dir,'identity.json');
    const current = existsSync(manifest) ? JSON.parse(readFileSync(manifest,'utf8')) : null;
    if (current?.engineId === bootstrap.engineId && current.enrollmentSession === bootstrap.sessionId) return current.engineId;
    if (mode === 'new' && current) throw new Error('本机已有节点身份');
    if (mode === 'adopt' && (current?.engineId !== bootstrap.engineId || current?.mqtt)) {
      throw new Error('原位纳管需要同一历史引擎的本机证书');
    }
    const {versionName} = await import(pathToFileURL(join(appHome,'host/version.ts')).href);
    const {key,request} = prepareAttempt({dir:pendingDir,bootstrap,code,
      previous:mode === 'adopt' ? current : null,switchFromEngineId,engineVersion:versionName()});
    const result = await requestCertificate(bootstrap,request);
    const {engineId,clientId,engineEpoch,identityRevision,caRef,certificate,mqttUsername} = result;
    if (engineId !== bootstrap.engineId || typeof clientId !== 'string' || !SESSION.test(clientId) ||
        clientId === bootstrap.clientId || typeof engineEpoch !== 'string' || !EPOCH.test(engineEpoch) ||
        mqttUsername !== 'steer-managed-'+clientId || !/^[1-9]\d{0,18}$/.test(identityRevision ?? '')) {
      throw new Error('正式引擎身份与本次 MQTT 领证不匹配');
    }
    const brokerAddress = brokerEndpoint(result.brokerUri);
    if (!['wss:','mqtts:'].includes(new URL(brokerAddress).protocol)) throw new Error('引擎接入需要 TLS Broker');
    const privateKey = readFileSync(key);
    const signed = new X509Certificate(certificate);
    if (!signed.checkPrivateKey(createPrivateKey(privateKey)) || signed.subject !== 'CN='+clientId) {
      throw new Error('签发证书与本机密钥或节点身份不匹配');
    }
    const password = createHmac('sha256',bootstrap.password)
      .update('steer-engine-session/v1/'+clientId+'/'+engineEpoch).digest('base64url');
    const destination = mkdtempSync(join(dir,'request-'));
    const identity = {engineId,clientId,engineEpoch,brokerAddress,caRef,identityRevision,
      enrollmentSession:bootstrap.sessionId,mqtt:{username:mqttUsername,password},
      certFile:join(destination,'node.crt'),keyFile:join(destination,'node.key'),
      ...(ca && {caFile:join(destination,'broker-ca.pem')})};
    writeFileSync(identity.certFile,certificate,{mode:0o600});
    writeFileSync(identity.keyFile,privateKey,{mode:0o600});
    if (ca) writeFileSync(identity.caFile,ca,{mode:0o600});
    const prepared = join(destination,'identity.json');
    writeFileSync(prepared,JSON.stringify(identity)+'\n',{mode:0o600});
    if (mode === 'adopt') renameSync(prepared,manifest);
    else linkSync(prepared,manifest);
    return identity.engineId;
  } finally {lock.close();}
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const {values} = parseArgs({options:{'switch-from':{type:'string'},adopt:{type:'boolean'},
      'broker-ca':{type:'string'},'app-home':{type:'string'}}});
    const home = resolve(process.env.AGENT_AUTOLOOP_HOME || join(homedir(),'.agent-autoloop'));
    const id = await enroll({brokerCa:values['broker-ca'] || process.env.STEER_BROKER_CA || process.env.NODE_EXTRA_CA_CERTS,
      home,mode:values.adopt ? 'adopt' : 'new',switchFromEngineId:values['switch-from'],
      appHome:resolve(values['app-home'] || process.env.STEER_AUTOLOOP_APP_HOME || join(home,'app')),code:await readCode(8192)});
    console.log('节点已通过 MQTT 领证，引擎 ID '+id+'。首次上报后管理台将显示在线。');
  } catch (error) {console.error(error.message);process.exitCode=1;}
}
