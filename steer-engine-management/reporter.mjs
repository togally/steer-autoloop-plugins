import {randomUUID} from 'node:crypto';
import {existsSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import mqtt from 'mqtt';
import {releaseHandler,inventory} from './release.mjs';
import {applyBusinessBinding,mailBindingFailure,submitBusinessEvent} from './business-bindings.mjs';
import {mailHandler} from './mail.mjs';
import {MailPreparationError,prepareMail} from './mail-preparation.mjs';
import {observeWorkers} from './workers.mjs';
import {checkEngineHealth,directedHealthChecks} from './engine-health.mjs';
import {workerDirectoryHandler,workerSeen} from './directory-operations.mjs';
import {remoteDirectoryRelay} from './worker-directory-mqtt.mjs';
import {bindWorkerRuntime} from './worker-runtime-relay.mjs';
import {workerMqttHub} from './worker-mqtt-hub.mjs';
import version from './package.json' with {type:'json'};

function required(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('缺少 ' + field);
  return value;
}

export function mqttSettings(options, env = process.env) {
  const engineId = required(options.engineId, 'engineId');
  if (!/^[1-9][0-9]{0,18}$/.test(engineId)) throw new Error('引擎 ID 应为十进制字符串');
  const engineEpoch = required(options.engineEpoch, 'engineEpoch');
  const clientId = required(options.clientId, 'clientId');
  const broker = new URL(required(env.STEER_NODE_MQTT_BROKER_URI ?? options.brokerAddress, 'brokerAddress'));
  const tls = broker.protocol === 'mqtts:';
  const websocket = broker.protocol === 'wss:';
  if (broker.username || broker.password || broker.search || broker.hash || (websocket ? broker.pathname !== '/mqtt' : !['','/'].includes(broker.pathname)))
    throw new Error('Broker 地址格式错误（WSS 路径应为 /mqtt）');
  if (!tls && !websocket && !(broker.protocol === 'mqtt:' && ['127.0.0.1','[::1]'].includes(broker.hostname)))
    throw new Error('远端 MQTT 连接必须使用 TLS');
  const connectOptions = {clientId, protocolVersion:5, clean:false, reconnectPeriod:2000, reconnectOnConnackError:true,
    connectTimeout:10000, properties:{sessionExpiryInterval:86400}};
  if (tls) {
    if (env.STEER_NODE_CA_FILE) connectOptions.ca = readFileSync(env.STEER_NODE_CA_FILE);
    connectOptions.cert = readFileSync(required(env.STEER_NODE_CERT_FILE, 'STEER_NODE_CERT_FILE'));
    connectOptions.key = readFileSync(required(env.STEER_NODE_KEY_FILE, 'STEER_NODE_KEY_FILE'));
  }
  if (websocket) {
    required(env.STEER_NODE_MQTT_USERNAME, 'STEER_NODE_MQTT_USERNAME');
    required(env.STEER_NODE_MQTT_PASSWORD, 'STEER_NODE_MQTT_PASSWORD');
    // WSS 可使用 Broker 分配的连接名称，节点签发身份仍用于所有回执。
    if (env.STEER_NODE_MQTT_CLIENT_ID !== undefined) {
      const match = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)-steer-autoloop-([0-9]{3,19})$/.exec(env.STEER_NODE_MQTT_CLIENT_ID);
      if (!match || match[1].length > 20 || match[2] === '000' ||
          (match[2].length > 3 && match[2][0] === '0') || BigInt(match[2]) > 9223372036854775807n)
        throw new Error('STEER_NODE_MQTT_CLIENT_ID 格式错误');
      connectOptions.clientId = env.STEER_NODE_MQTT_CLIENT_ID;
    }
    if (env.STEER_NODE_CA_FILE) connectOptions.ca = readFileSync(env.STEER_NODE_CA_FILE);
    connectOptions.rejectUnauthorized = true;
  }
  if (env.STEER_NODE_MQTT_USERNAME) connectOptions.username = env.STEER_NODE_MQTT_USERNAME;
  if (env.STEER_NODE_MQTT_PASSWORD) connectOptions.password = env.STEER_NODE_MQTT_PASSWORD;
  return {engineId, engineEpoch, clientId, address:broker.href, connectOptions,
    topic:'steer/v1/steer/engines/' + engineId + '/up/status'};
}

export async function runReporter({options, signal, log}) {
  const home = process.env.AGENT_AUTOLOOP_HOME || resolve(homedir(), '.agent-autoloop');
  // 已领证节点从原子写入的本地身份文件取得专属连接信息。
  const manifest = resolve(home,'steer-node/identity.json');
  const identity = existsSync(manifest) ? JSON.parse(readFileSync(manifest,'utf8')) : null;
  if (!identity && !options.engineId) throw new Error('尚未接入 Steer，请使用 enroll.mjs 认领节点身份');
  const credentialsPath = resolve(home,'steer-node/mqtt-credentials.json');
  let env = process.env;
  if (identity?.mqtt) {
    env = {...process.env,STEER_NODE_MQTT_USERNAME:identity.mqtt.username,
      STEER_NODE_MQTT_PASSWORD:identity.mqtt.password,STEER_NODE_MQTT_CLIENT_ID:identity.clientId,
      STEER_NODE_MQTT_BROKER_URI:identity.brokerAddress};
  } else if (identity && existsSync(credentialsPath)) {
    const saved = JSON.parse(readFileSync(credentialsPath,'utf8'));
    if (saved.clientId !== identity.clientId) throw new Error('MQTT 配置与当前节点不匹配，请重新运行 configure.sh');
    env = {...process.env,STEER_NODE_MQTT_USERNAME:saved.username,STEER_NODE_MQTT_PASSWORD:saved.password,
      STEER_NODE_MQTT_CLIENT_ID:identity.clientId};
  }
  const settings = identity ? mqttSettings(identity,{...env, STEER_NODE_CA_FILE:identity.caFile,
    STEER_NODE_CERT_FILE:identity.certFile,STEER_NODE_KEY_FILE:identity.keyFile}) : mqttSettings(options);
  const database = resolve(home, 'hub.db');
  const upstream = resolve(options.appHome || resolve(home,'app'), 'host/version.ts');
  const {versionName} = await import(pathToFileURL(upstream).href);
  const engineVersion = versionName();
  const bootId = randomUUID();
  let seq = 0n;
  const client = mqtt.connect(settings.address, {...settings.connectOptions, manualConnect:true});
  client.on('error', e => {
    log('MQTT 连接异常：' + (e.code || e.name));
    if ([134,135].includes(e.code)) recordActivation({error:'Broker 拒绝节点登录，请检查节点账号和密码'});
  });
  // 每次连接立即采样。离线期间不积压观测，重连时重新读取数据库。
  let timer;
  let pending = false;
  let mailError, mailAccess;
  function recordActivation(result) {
    if (typeof options.activationId !== 'string') return;
    const receipt = resolve(home,'steer-node/activation.json');
    const tmp = receipt + '.' + bootId;
    writeFileSync(tmp,JSON.stringify({activationId:options.activationId,engineId:settings.engineId,
      clientId:settings.clientId,...result}),{mode:0o600});
    renameSync(tmp,receipt);
  }
  async function report() {
    if (!client.connected || signal.aborted || pending) return;
    try {
      pending = true;
      const selfCheck = await checkEngineHealth(home);
      let workers = [];
      let nativeAgents = [];
      try {
        workers = observeWorkers(database);
        if (options.releaseEnabled === true) nativeAgents = inventory(database);
      } catch (error) {
        log('Worker 采样不可用：' + (error.code || error.name));
      }
      // 服务端按 Worker 合并观测；分包避免单个大引擎超过接收端的报文上限。
      for (let offset = 0; offset < Math.max(1, workers.length); offset += 128) {
        if (!client.connected || signal.aborted) return;
        const now = new Date();
        const messageId = randomUUID();
        const envelope = {schemaVersion:1, messageId, type:'OSD', tenant:'steer',
          engineId:settings.engineId, engineEpoch:settings.engineEpoch, operationId:null,
          traceId:messageId, createdAt:now.toISOString(), expiresAt:new Date(+now + 180000).toISOString(),
          payload:{selfCheck,clientId:settings.clientId, mqttClientId:settings.connectOptions.clientId, brokerAddress:settings.address, bootId, seq:String(++seq), reportedAt:now.toISOString(),
            nodeVersion:version.version, engineVersion, ...(options.releaseEnabled===true?{nativeAgents}:{}), workers:workers.slice(offset,offset+128)}};
        await client.publishAsync(settings.topic, JSON.stringify(envelope),
          {qos:1, retain:false, properties:{messageExpiryInterval:180}});
      }
      let mailReady = false;
      if (mailAccess) {
        try {mailReady = !mailBindingFailure(home,mailAccess);}
        catch {log('邮箱原生配置读回失败');}
      }
      recordActivation({workers:workers.length,reportedAt:new Date().toISOString(),
        localWorkerLastSeenAt:workers.find(worker => worker.key === options.activationWorker)?.lastSeenAt ?? null,
        ...(options.mailEnabled === true && {mailReady,...(mailError && {mailError})})});
      if(releases && client.connected) {
        await releases?.baseline();
      }
    } catch (e) {
      if (e.code === 135) recordActivation({error:'MQTT 已连接，但 Broker 拒绝向 '+settings.topic+' 发布心跳（0x87）'});
      if (!signal.aborted) log('Worker 采样或 MQTT 上报失败：' + (e.code || e.name));
    } finally {
      pending = false;
    }
  }
  let releases;
  let work=Promise.resolve(), pollTimer, pollScheduled=false;
  if(options.releaseEnabled===true || options.mailEnabled===true) {
    const base=settings.topic.slice(0,-'up/status'.length);
    const {parseRules}=await import(pathToFileURL(resolve(dirname(upstream),'../protocol/rules.ts')).href);
    const send=async(type,operationId,payload,traceId)=>{
        const now=Date.now();
        if ((type.startsWith('WORKER_RUNTIME_CONFIG_') ||
          ['WORKER_GLM_RESULT','WORKER_MODEL_PROVIDER_RESULT'].includes(type)) && !client.connected) {
          throw new Error('配置通道未连接');
        }
        await client.publishAsync(base+'up/receipt',JSON.stringify({schemaVersion:1,messageId:randomUUID(),
          type,tenant:'steer',engineId:settings.engineId,engineEpoch:settings.engineEpoch,operationId,traceId,
          createdAt:new Date(now).toISOString(),expiresAt:new Date(now+180000).toISOString(),payload}),
          {qos:1,retain:false,properties:{messageExpiryInterval:180}});
      };
    const runtimeWorker=bindWorkerRuntime({settings,send,signal});
    const nativeWorker = globalThis[Symbol.for('steer.autoloop.mqtt-worker')];
    const mqttWorker = nativeWorker ? workerMqttHub({home,settings,client,send,signal,log,
      native:await nativeWorker.native(),handle:nativeWorker.handle}) : null;
    let mail;
    const loadRuntime = () => import(pathToFileURL(resolve(dirname(upstream),'runtime.ts')).href);
    async function ensureMail() {
      if (options.mailEnabled !== true) return;
      try {
        if (mailAccess && !mailBindingFailure(home,mailAccess)) return mailAccess;
        const runtime = await loadRuntime();
        const credentials = prepareMail(home,runtime);
        mail = mailHandler({home,settings,send,signal,...credentials});
        mailError = undefined;
        mailAccess = {ready:true,...credentials};
        return mailAccess;
      } catch (error) {
        mailError = error instanceof MailPreparationError ? error.message : '邮箱能力准备失败，请检查本机规则文件和服务账号权限';
        log(mailError);
      }
    }
    await ensureMail();
    if(options.releaseEnabled===true) releases=releaseHandler({home,settings,options,engineVersion,signal,send,
      parse:text=>parseRules(text,Date.now(),Intl.DateTimeFormat().resolvedOptions().timeZone)});
    const selfCheck=directedHealthChecks({home,settings,send});
    const roots=process.env.STEER_LOCAL_WORKER_DIRECTORY_ROOTS;
    const directory=workerDirectoryHandler({home,settings,send,
      localWorker:process.env.STEER_LOCAL_WORKER_KEY,roots:roots ? JSON.parse(roots) : []});
    const remoteFile=process.env.STEER_REMOTE_WORKER_DIRECTORY_KEYS_FILE;
    const remote=remoteDirectoryRelay({home,settings,client,send,
      secretFiles:remoteFile ? JSON.parse(readFileSync(remoteFile,'utf8')) : {}});
    function enqueue(action) {
      work=work.then(action).catch(e=>log('规则发布或验证失败：'+e.message));
    }
    client.on('message',(topic,bytes,packet)=>{
      if (mqttWorker?.message(topic,bytes,packet)) return;
      if(packet.retain || bytes.length>400000)return;
      if(remote.topics.includes(topic))return enqueue(()=>remote.receipt(topic,bytes));
      if(![base+'down/command',base+'down/event'].includes(topic))return;
      let message;
      try {message=JSON.parse(bytes);} catch {return;}
      if(message.type==='WORKER_RUNTIME_CONFIG_SNAPSHOT' && topic===base+'down/command') return runtimeWorker.snapshot(message);
      enqueue(async()=>{
        if(message.type==='BRANCH_CLEANUP' && topic===base+'down/command')return mqttWorker?.cleanup(message);
        if(message.type==='WORKER_CREDENTIAL_REGISTER' && topic===base+'down/command') {
          return mqttWorker?.register(message);
        }
        if(message.type==='WORKER_DIRECTORY' && topic===base+'down/command') {
          if (message.payload?.workingRootRevision) {
            const {workerKey,op} = message.payload;
            if (workerSeen(home,workerKey)) return runtimeWorker.directory(message);
            return send('WORKER_DIRECTORY_RESULT',message.operationId,{clientId:settings.clientId,
              workerKey,op,result:'OFFLINE'},message.traceId);
          }
          if(!await remote.command(message)) return directory(message);
          return;
        }
        if(['PLUGIN_EVENT','DEVELOPMENT_EVENT'].includes(message.type) && topic===base+'down/event') return submitBusinessEvent(home,settings,message,send,signal);
        if(message.type==='SELF_CHECK' && topic===base+'down/command') return selfCheck(message);
        if(message.type==='PLUGIN_BINDING' && topic===base+'down/command') {
          return applyBusinessBinding(home,settings,message,send,mailAccess,{runtime:loadRuntime,mail:ensureMail});
        }
        if(['MAIL_RECEIVED','MAIL_ANSWER','MAIL_CARD_STORED'].includes(message.type)) return mail && mail(message,topic.slice(base.length));
        return releases?.handle(message,topic.slice(base.length));
      });
    });
    client.on('connect',()=>enqueue(async()=>{
      await client.subscribeAsync([base+'down/command',base+'down/event',...remote.topics],{qos:1});
      if (mqttWorker) {
        try {
          const grants = await client.subscribeAsync(mqttWorker.subscription,{qos:1});
          if (!grants.some(grant=>grant.topic===mqttWorker.subscription && grant.qos<=1)) {
            log('Broker 未授权引擎接收所属 Worker 的 MQTT 请求');
          }
        } catch (error) {log('Worker MQTT 订阅失败 '+(error.code || error.name));}
      }
      await releases?.baseline();
    }));
    pollTimer=setInterval(()=>{
      if(!client.connected || pollScheduled)return;
      pollScheduled=true;
      enqueue(async()=>{try{await releases?.poll();}finally{pollScheduled=false;}});
    },1000);
  }
  client.on('connect', report);
  try {
    if (signal.aborted) return;
    client.connect();
    timer = setInterval(report, 30000);
    await new Promise(resolve => signal.addEventListener('abort', resolve, {once:true}));
  } finally {
    clearInterval(timer);clearInterval(pollTimer);
    await client.endAsync(true);
  }
}
