import {createHash, createPrivateKey, X509Certificate} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline/promises';
import {Writable} from 'node:stream';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import plugin from './package.json' with {type:'json'};

async function readCode() {
  if (!process.stdin.isTTY) {
    let text = '';
    for await (const chunk of process.stdin) {
      text += chunk;
      if (text.length > 256) throw new Error('接入码过长');
    }
    return text.trim();
  }
  process.stderr.write('请输入列表中的一次性接入码（输入隐藏）: ');
  const muted = new Writable({write(_chunk, _encoding, callback) {callback();}});
  const input = createInterface({input:process.stdin,output:muted,terminal:true});
  try {return (await input.question('')).trim();}
  finally {input.close(); process.stderr.write('\n');}
}

export async function enroll({server, brokerCa, home, appHome, code, switchFromEngineId, mode = 'new'}) {
  const origin = new URL(server);
  if (origin.protocol !== 'https:' || origin.href !== origin.origin+'/' || origin.username || origin.password)
    throw new Error('请填写不含路径和凭据的 HTTPS 接入地址');
  if (!code || code.length > 256) throw new Error('请输入有效的接入码');
  const ca = readFileSync(brokerCa);
  new X509Certificate(ca);
  const {versionName} = await import(pathToFileURL(join(appHome,'host/version.ts')).href);
  const engineVersion = versionName();
  const dir = join(home,'steer-node');
  mkdirSync(dir,{recursive:true,mode:0o700});
  const manifest = join(dir,'identity.json');
  const lock = join(dir,'enrolling');
  if (mode === 'new' && existsSync(manifest)) throw new Error('本机已有节点身份');
  try {mkdirSync(lock,{mode:0o700});}
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('已有接入操作。若上次进程中断，请先核对签发记录，再移除 enrolling 空目录');
    throw error;
  }
  try {
    if (mode === 'new' && existsSync(manifest)) throw new Error('本机已有节点身份');
    // 同一次认领只提交本机公钥。网络中断时保留私钥与 CSR 供核对。
    const attempt = mkdtempSync(join(dir,'request-'));
    const previous = mode === 'adopt' ? JSON.parse(readFileSync(manifest,'utf8')) : null;
    const key = previous?.keyFile || join(attempt,'node.key');
    const csr = join(attempt,'request.der');
    const keyArgs = previous ? ['-key',key] : ['-newkey','rsa:3072','-nodes','-keyout',key];
    const challenge = createHash('sha256').update(code,'ascii').digest('hex');
    execFileSync('openssl',['req','-new',...keyArgs,'-sha256','-subj','/CN='+challenge,
      '-outform','DER','-out',csr],{stdio:'ignore'});
    const response = await fetch(new URL('/integration/v1/nodes/enroll',origin),{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),headers:{'Content-Type':'application/json'},
      body:JSON.stringify({code,...(switchFromEngineId ? {switchFromEngineId} : {}),...(previous ? {previousCertificate:readFileSync(previous.certFile,'utf8')} : {}),publicKeyRequest:readFileSync(csr).toString('base64'),nodeVersion:plugin.version,engineVersion})
    });
    if (response.status !== 201) {
      // 凭据已明确拒绝，本地临时密钥无需留存。超时、服务故障则保留请求供核对。
      if ([400,401,403,404,409,410,413,422,429].includes(response.status)) {
        rmSync(attempt,{recursive:true});
      }
      const reason = await response.json().catch(()=>({}));
      throw new Error('节点认领失败（HTTP '+response.status+'，'+String(reason.code || '请核对签发记录')+'）');
    }
    const result = await response.json();
    const certificate = new X509Certificate(result.certificate);
    if (!certificate.checkPrivateKey(createPrivateKey(readFileSync(key))) ||
        certificate.subject !== 'CN='+result.clientId) throw new Error('签发证书与本机密钥或节点身份不匹配');
    const identity = {engineId:result.engineId,clientId:result.clientId,engineEpoch:result.engineEpoch,
      brokerAddress:result.brokerUri,caRef:result.caRef,identityRevision:result.identityRevision,
      ...(result.mqttPassword && result.mqttUsername ? {mqtt:{username:result.mqttUsername,password:result.mqttPassword}} : {}),
      caFile:join(attempt,'broker-ca.pem'),certFile:join(attempt,'node.crt'),keyFile:key};
    if (!['mqtts:','wss:'].includes(new URL(identity.brokerAddress).protocol)) throw new Error('节点接入需要 TLS Broker');
    writeFileSync(identity.certFile,result.certificate,{mode:0o600});
    writeFileSync(identity.caFile,ca,{mode:0o600});
    const prepared = join(attempt,'identity.json');
    writeFileSync(prepared,JSON.stringify(identity)+'\n',{mode:0o600});
    if (mode === 'new') linkSync(prepared,manifest);
    else renameSync(prepared,manifest);
    return identity.engineId;
  } finally {rmdirSync(lock);}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const {values} = parseArgs({options:{'switch-from':{type:'string'},adopt:{type:'boolean'},server:{type:'string'},'broker-ca':{type:'string'},'app-home':{type:'string'}}});
    if (!values.server || !values['broker-ca']) throw new Error('用法：node enroll.mjs --server https://平台域名 --broker-ca /path/broker-ca.pem');
    const home = resolve(process.env.AGENT_AUTOLOOP_HOME || join(homedir(),'.agent-autoloop'));
    const id = await enroll({server:values.server,brokerCa:values['broker-ca'],home,mode:values.adopt ? 'adopt' : 'new',
      switchFromEngineId:values['switch-from'],appHome:resolve(values['app-home'] || join(home,'app')),code:await readCode()});
    console.log('节点已领证，引擎 ID '+id+'。首次上报后管理台将显示在线。');
  } catch (e) {console.error(e.message);process.exitCode=1;}
}
