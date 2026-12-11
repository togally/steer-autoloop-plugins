import {constants,createDecipheriv,createHash,generateKeyPairSync,privateDecrypt,randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {completeGlm} from './glm-cli.mjs';

const retryAfterMs = 60_000;
const revisionPattern = /^[1-9]\d{0,18}$/;
const apiKeyPattern = /^[!-~]{1,4096}$/;

function workerProfile(home) {
  try {
    const {url,worker,steerMqtt} = JSON.parse(readFileSync(join(home,'config.json'),'utf8'));
    return createHash('sha256').update(JSON.stringify([url,worker?.name,steerMqtt?.engineId,steerMqtt?.url])).digest('hex');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function stateFile(home, provider) {
  return join(home,'steer-node',provider,'global-settings.json');
}

function readState(home, provider) {
  try {
    return JSON.parse(readFileSync(stateFile(home, provider),'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function writeState(home, provider, state) {
  const directory = join(home,'steer-node',provider);
  mkdirSync(directory,{recursive:true,mode:0o700});
  const staging = join(directory,'.global-settings-' + randomUUID());
  writeFileSync(staging,JSON.stringify(state),{mode:0o600,flag:'wx'});
  renameSync(staging,stateFile(home, provider));
}

export function verifiedGlmKey(home) {
  const state = readState(home,'glm');
  if (!state) return readFileSync(join(home,'steer-node','glm','api-key'),'utf8');
  if ((state.profile && state.profile !== workerProfile(home)) || state.status !== 'READY' || !apiKeyPattern.test(state.key ?? '')) {
    throw new Error('该 Worker 的全局智谱 API Key 尚未通过验证');
  }
  return state.key;
}

export function verifiedMiniMaxDirectory(home) {
  const state = readState(home,'minimax');
  if (!state) return join(home,'steer-node','minimax');
  if (state.profile !== workerProfile(home) || state.status !== 'READY' || !revisionPattern.test(state.revision)) {
    throw new Error('该 Worker 的全局 MiniMax API Key 尚未通过验证');
  }
  return join(home,'steer-node','minimax','global-' + state.revision);
}

export function createGlmSynchronizer(home, request, probe = completeGlm, now = Date.now) {
  return createModelSynchronizer(home, request, 'glm',
    key => probe(key,'glm-5.3-flash','只回复 OK。',fetch,{maxTokens:256,timeoutMs:15000}), now);
}

export function createModelSynchronizer(home, request, provider, probe, now = Date.now) {
  const legacy = provider === 'glm';
  const {publicKey,privateKey} = generateKeyPairSync('rsa',{
    modulusLength:3072,publicKeyEncoding:{type:'spki',format:'der'},
  });
  const encoded = publicKey.toString('base64');
  let acknowledged;
  return async function syncModel() {
    const profile = workerProfile(home);
    const cached = readState(home,provider);
    const prior = cached?.profile === profile ? cached : null;
    const needsRetry = prior?.status === 'CHECK_FAILED' && now() - prior.checkedAt >= retryAfterMs;
    const next = await request({
      kind:legacy ? 'glmFetch' : 'modelProviderFetch',publicKey:encoded,...(!legacy && {provider}),
      ...(!needsRetry && prior && {knownRevision:prior.revision}),
    });
    const config = next?.[legacy ? 'glm' : 'modelProvider'];
    if (!config) return;
    const {revision,sealedKey,traceId,iv,ciphertext} = config;
    if (!revisionPattern.test(revision) || typeof traceId !== 'string') return;
    if (prior && BigInt(prior.revision) > BigInt(revision)) return;
    let state = prior;
    if (sealedKey) {
      const payload = privateDecrypt({key:privateKey,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},
        Buffer.from(sealedKey,'base64'));
      let key = payload.toString('utf8');
      if (!legacy) {
        const encrypted = Buffer.from(ciphertext,'base64');
        const decipher = createDecipheriv('aes-256-gcm',payload,Buffer.from(iv,'base64'));
        decipher.setAuthTag(encrypted.subarray(-16));
        key = Buffer.concat([decipher.update(encrypted.subarray(0,-16)),decipher.final()]).toString('utf8');
      }
      if (!apiKeyPattern.test(key)) throw new Error('收到的模型 API Key 格式无效');
      let status;
      try {
        await probe(key,revision);
        status = 'READY';
      } catch (error) {
        status = [401,403].includes(error.status) ? 'INVALID_KEY' : 'CHECK_FAILED';
      }
      state = {profile,revision,status,checkedAt:now(),...(legacy && status === 'READY' && {key})};
      writeState(home,provider,state);
    }
    if (state?.revision !== revision) return;
    const observation = profile + ':' + revision + ':' + state.checkedAt;
    if (observation !== acknowledged) {
      await request({kind:legacy ? 'glmResult' : 'modelProviderResult',
        ...(!legacy && {provider}),revision,traceId,status:state.status});
      acknowledged = observation;
    }
  };
}
