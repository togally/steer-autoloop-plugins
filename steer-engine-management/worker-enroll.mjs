import {createHash,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,openSync,readFileSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {homedir,hostname} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import {readCode} from './code-input.mjs';
import {startService} from './start-service.mjs';
import {brokerEndpoint,ENGINE_ID,requestClient,UUID,WORKER_KEY,workerTopics} from './worker-mqtt-transport.mjs';

const SESSION = /^[A-Za-z0-9_-]{1,128}$/;
const PRIVATE = /^[A-Za-z0-9_-]{43}$/;
const WORKER_ID_MAX_LENGTH = 160;
// 新登记的 ID 既要能写入 Autoloop 规则，也要符合 MQTT 的长度限制。
const WORKER_ID = /^[a-z][a-z0-9-]*$/;
const WORKER_ID_REQUIREMENTS = '须以小写字母开头，只能使用小写字母、数字和连字符，最多 160 个字符';
const PREFIX = 'steer-worker-v1.';
const LOOPBACK = 'http://127.0.0.1';
const read = file => JSON.parse(readFileSync(file,'utf8'));

function write(file, data) {
  writeText(file,JSON.stringify(data,null,2)+'\n');
}

function writeText(file, text) {
  const temp = file + '.' + randomUUID() + '.tmp';
  writeFileSync(temp,text,{mode:0o600,flag:'wx'});
  renameSync(temp,file);
}

export function parseWorkerCode(code) {
  if (!code.startsWith(PREFIX) || code.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(code.slice(PREFIX.length))) {
    throw new Error('请输入 Worker 专用接入码');
  }
  let data;
  try {data = JSON.parse(Buffer.from(code.slice(PREFIX.length),'base64url'));}
  catch {throw new Error('Worker 接入码格式无效');}
  const {brokerUri,sessionId,clientId,password,expiresAt} = data ?? {};
  if (typeof sessionId !== 'string' || !SESSION.test(sessionId) || typeof clientId !== 'string' ||
      !SESSION.test(clientId) || typeof password !== 'string' || password.length < 16 || password.length > 256 ||
      typeof brokerUri !== 'string' || !(Date.parse(expiresAt) > Date.now())) {
    throw new Error('Worker 接入码无效或已过期');
  }
  return {brokerUri:brokerEndpoint(brokerUri),sessionId,clientId,password,expiresAt,username:'steer-managed-'+clientId};
}

export function defaultWorker(host = hostname()) {
  const slug = host.toLowerCase().replace(/[^a-z0-9-]+/g,'-').replace(/^-+|-+$/g,'');
  if (!slug) return 'worker';
  const name = /^[a-z]/.test(slug) ? slug : 'worker-' + slug;
  return name.slice(0,WORKER_ID_MAX_LENGTH).replace(/-+$/,'');
}

function isWorkerId(name) {
  return typeof name === 'string' && name.length <= WORKER_ID_MAX_LENGTH && WORKER_ID.test(name);
}

function validateExplicitName(name) {
  if (name !== undefined && !isWorkerId(name)) throw new Error('Worker ID ' + WORKER_ID_REQUIREMENTS);
}

async function selectEngine(engines, provided) {
  if (!Array.isArray(engines) || !engines.length) throw new Error('尚无授权且在线的引擎');
  if (provided) {
    if (!engines.some(engine=>engine.engineId === provided)) throw new Error('该引擎不在本次可接入的列表中');
    return provided;
  }
  console.log('可接入的引擎');
  for (const [index, engine] of engines.entries()) console.log(`${index + 1} ${engine.name}（${engine.engineId}）`);
  // 接入码可从管道传入。引擎必须由操作终端明确单选，自动化可以传 --engine。
  const {createInterface} = await import('node:readline/promises');
  let terminal = process.stdin;
  if (!process.stdin.isTTY) {
    if (process.platform==='win32') throw Error('请在交互式 PowerShell 中选择引擎，或使用 -Engine 指定引擎');
    const {ReadStream} = await import('node:tty');
    try {terminal = new ReadStream(openSync('/dev/tty','r'));}
    catch {throw new Error('在终端选择一台引擎，或使用 --engine 指定引擎');}
  }
  const input = createInterface({input:terminal,output:process.stderr,terminal:true});
  try {
    const choice = (await input.question('请选择一台引擎：')).trim();
    if (!/^[1-9]\d*$/.test(choice) || !engines[Number(choice)-1]) throw new Error('引擎选择无效');
    return engines[Number(choice)-1].engineId;
  } finally {
    input.close();
    if (terminal === process.stdin) terminal.pause();
    else terminal.destroy();
  }
}

export async function waitForWorker(home, mqtt, seconds, since = 0) {
  const path = join(home,'steer-node','worker-mqtt-loopback.json');
  const deadline = Date.now() + 1000 * seconds;
  do {
    try {
      const active = read(path);
      const at = Date.parse(active.authenticatedAt);
      const age = Date.now() - at;
      if (active.key === mqtt.workerKey && active.engineId === mqtt.engineId &&
          at >= since && age >= 0 && age < 120000 && Number.isSafeInteger(active.pid) && active.pid > 0) {
        process.kill(active.pid,0);
        return true;
      }
    } catch {}
    if (Date.now() < deadline) await delay(500);
  } while (Date.now() < deadline);
  return false;
}

async function activateReplacement(home, mqtt) {
  const since = Date.now();
  await startService(home);
  if (!await waitForWorker(home,mqtt,75,since)) throw new Error('新引擎未确认 Worker 在线');
}

export async function enrollWorker({home, code, engine, name, caFile, replace = false, choose = selectEngine,
  connect = requestClient, activate = activateReplacement, restart = startService}) {
  validateExplicitName(name);
  const bootstrap = parseWorkerCode(code);
  if (caFile) bootstrap.caFile = resolve(caFile);
  const stateDir = join(home,'steer-node');
  mkdirSync(stateDir,{recursive:true,mode:0o700});
  const lock = new DatabaseSync(join(stateDir,'worker-enroll.lock'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
    const configFile = join(home,'config.json');
    const original = existsSync(configFile) ? readFileSync(configFile,'utf8') : undefined;
    const config = original ? JSON.parse(original) : {};
    if (config.hub || config.owner || config.source || Object.keys(config.channels ?? {}).length) {
      throw new Error('请为此 Worker 使用独立的 Autoloop 实例目录');
    }
    const previous = config.worker;
    if (replace && !config.steerMqtt) throw new Error('本机尚无 Worker 登记，请先安装 Worker');
    const pendingFile = join(stateDir,replace ? 'worker-rejoin-pending.json' : 'worker-enroll-pending.json');
    const stored = (!config.steerMqtt || replace) && existsSync(pendingFile) ? read(pendingFile) : null;
    const pending = stored?.sessionId === bootstrap.sessionId ? stored : null;
    const workerKey = previous?.name ?? pending?.workerKey ?? name ?? defaultWorker();
    if (typeof workerKey !== 'string' || !WORKER_KEY.test(workerKey) || (name !== undefined && workerKey !== name) ||
        (previous && !PRIVATE.test(previous.key))) throw new Error('现有 Worker 身份无效或请求改名');
    if (config.steerMqtt && !replace) {
      if (config.steerMqtt.workerKey !== workerKey || (engine && config.steerMqtt.engineId !== engine)) {
        throw new Error('Worker 已登记到另一引擎，先保留现有实例');
      }
      return {workerKey,engineId:config.steerMqtt.engineId,resumed:true};
    }
    if (!isWorkerId(workerKey)) throw new Error('用于登记的现有 Worker ID ' + WORKER_ID_REQUIREMENTS + '，请核对原实例身份');
    if (pending && (pending.workerKey !== workerKey || !PRIVATE.test(pending.nativeKey) ||
        !UUID.test(pending.requestId) || (!replace && previous && previous.key !== pending.nativeKey))) {
      throw new Error('此前 Worker 接入记录的本机身份不一致');
    }
    const nativeKey = pending?.nativeKey || (!replace && previous?.key) || randomBytes(32).toString('base64url');
    const credentialSha256 = createHash('sha256').update(nativeKey).digest('hex');
    const base = 'steer/v1/steer/workers/bootstrap/' + bootstrap.sessionId;
    const rpc = connect(bootstrap,{up:base+'/up',down:base+'/down'});
    const deadline = Math.min(Date.parse(bootstrap.expiresAt),Date.now()+120000);
    async function request(message, type) {
      while (Date.now() < deadline) {
        const reply = await rpc.request(message);
        if (reply?.type === type) return reply;
        await delay(300);
      }
      throw new Error('Worker MQTT 接入超时，请检查 Broker 连接后用原码重试');
    }
    try {
      let target = pending?.sessionId === bootstrap.sessionId ? pending.engineId : null;
      if (target && engine && target !== engine) throw new Error('这次接入已选择另一台引擎');
      if (!target) {
        const discovery = await request({type:'DISCOVER',requestId:randomUUID()},'DISCOVERY');
        if (discovery.status !== 'READY') throw new Error('获取引擎目录失败：'+(discovery.reasonCode || discovery.status));
        target = await choose(discovery.engines,engine);
      }
      if (typeof target !== 'string' || !ENGINE_ID.test(target)) throw new Error('引擎身份无效');
      if (replace && target === config.steerMqtt.engineId) {
        throw new Error('请选择与当前登记不同的引擎');
      }
      workerTopics(target,workerKey);
      const requestId = pending?.sessionId === bootstrap.sessionId ? pending.requestId : randomUUID();
      write(pendingFile,{sessionId:bootstrap.sessionId,requestId,engineId:target,workerKey,nativeKey});
      let reply = await request({type:'ENROLL',requestId,engineId:target,workerKey,credentialSha256},'ENROLLMENT');
      while (reply.status === 'PENDING' && Date.now() < deadline) {
        await delay(800);
        reply = await request({type:'STATUS',requestId},'ENROLLMENT');
      }
      if (reply.status !== 'COMPLETED') throw new Error('Worker MQTT 接入未完成：'+(reply.reasonCode || reply.status));
      const {clientId,username,engineId,workerKey:registered} = reply.connection ?? {};
      if (engineId !== target || registered !== workerKey || typeof clientId !== 'string' || !SESSION.test(clientId) ||
          username !== 'steer-managed-'+clientId || clientId === bootstrap.clientId) {
        throw new Error('正式 Worker MQTT 身份与本次接入不符');
      }
      const password = createHmac('sha256',bootstrap.password).update('steer-worker-session/v1/'+clientId).digest('base64url');
      const unchanged = existsSync(configFile) ? readFileSync(configFile,'utf8') : undefined;
      if (unchanged !== original) throw new Error('Autoloop 配置已被修改，请重试接入');
      let persistedCa;
      if (bootstrap.caFile) {
        persistedCa = join(stateDir,replace ? 'worker-broker-ca-'+clientId+'.pem' : 'worker-broker-ca.pem');
        const temp = persistedCa + '.' + randomUUID();
        writeFileSync(temp,readFileSync(bootstrap.caFile),{mode:0o600,flag:'wx'});
        renameSync(temp,persistedCa);
      }
      const mqtt = {brokerUri:bootstrap.brokerUri,engineId,workerKey,clientId,username,password,
        ...(persistedCa && {caFile:persistedCa})};
      write(configFile,{...config,url:LOOPBACK,worker:{...previous,name:workerKey,key:nativeKey},steerMqtt:mqtt});
      if (replace) {
        // 只有新引擎确认在线才保留切换结果，失败时原样写回并恢复该实例。
        try {
          await activate(home,mqtt);
        } catch (error) {
          writeText(configFile,original);
          try { await restart(home); }
          catch { throw new Error('切换失败，已恢复原配置，原服务需要重新启动',{cause:error}); }
          throw new Error('切换失败，已恢复原配置和服务：'+error.message,{cause:error});
        }
      }
      rmSync(pendingFile,{force:true});
      return {workerKey,engineId,resumed:false};
    } finally {rpc.stop();}
  } finally {lock.close();}
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const {values} = parseArgs({options:{engine:{type:'string'},name:{type:'string'},'broker-ca':{type:'string'},
      status:{type:'boolean'},wait:{type:'string'},replace:{type:'boolean'}}});
    const home = resolve(process.env.AGENT_AUTOLOOP_HOME || join(homedir(),'.agent-autoloop'));
    if (values.status || values.wait !== undefined) {
      const file = join(home,'config.json');
      const mqtt = existsSync(file) ? read(file).steerMqtt : null;
      if (!mqtt) {
        console.log('Worker 尚未登记 MQTT 接入');
        process.exitCode = 2;
      }
      else {
        if (values.wait !== undefined && !/^([1-9][0-9]?|1[0-7][0-9]|180)$/.test(values.wait)) {
          throw new Error('--wait 需要 1 至 180 秒');
        }
        const fresh = await waitForWorker(home,mqtt,Number(values.wait || 0));
        console.log(JSON.stringify({workerKey:mqtt.workerKey,engineId:mqtt.engineId,transport:'mqtt',authenticated:Boolean(fresh)}));
        if (!fresh && values.wait !== undefined) process.exitCode = 3;
      }
    } else {
      validateExplicitName(values.name);
      const {workerKey,engineId} = await enrollWorker({home,code:await readCode(8192),engine:values.engine,name:values.name,
        caFile:values['broker-ca'] || process.env.NODE_EXTRA_CA_CERTS,replace:values.replace});
      console.log('Worker '+workerKey+' 已登记到引擎 '+engineId+(values.replace ? '，引擎已确认在线。' : '，启动 Autoloop 后将使用 MQTT 接单。'));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
