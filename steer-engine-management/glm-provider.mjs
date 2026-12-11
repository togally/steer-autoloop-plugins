import {constants,generateKeyPairSync,privateDecrypt,randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {completeGlm} from './glm-cli.mjs';

const retryAfterMs = 60_000;
const revisionPattern = /^[1-9]\d{0,18}$/;
const apiKeyPattern = /^[!-~]{1,256}$/;

function stateFile(home) {
  return join(home,'steer-node','glm','global-settings.json');
}

function readState(home) {
  try {
    return JSON.parse(readFileSync(stateFile(home),'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function writeState(home, state) {
  const directory = join(home,'steer-node','glm');
  mkdirSync(directory,{recursive:true,mode:0o700});
  const staging = join(directory,'.global-settings-' + randomUUID());
  writeFileSync(staging,JSON.stringify(state),{mode:0o600,flag:'wx'});
  renameSync(staging,stateFile(home));
}

export function verifiedGlmKey(home) {
  const state = readState(home);
  if (!state) return readFileSync(join(home,'steer-node','glm','api-key'),'utf8');
  if (state.status !== 'READY' || !apiKeyPattern.test(state.key ?? '')) {
    throw new Error('该 Worker 的全局智谱 API Key 尚未通过验证');
  }
  return state.key;
}

export function createGlmSynchronizer(home, request, probe = completeGlm, now = Date.now) {
  const {publicKey,privateKey} = generateKeyPairSync('rsa',{
    modulusLength:3072,publicKeyEncoding:{type:'spki',format:'der'},
  });
  const encoded = publicKey.toString('base64');
  let acknowledged;
  return async function syncGlm() {
    const prior = readState(home);
    const needsRetry = prior?.status === 'CHECK_FAILED' && now() - prior.checkedAt >= retryAfterMs;
    const next = await request({
      kind:'glmFetch',publicKey:encoded,...(!needsRetry && prior && {knownRevision:prior.revision}),
    });
    if (!next?.glm) return;
    const {revision,sealedKey,traceId} = next.glm;
    if (!revisionPattern.test(revision) || typeof traceId !== 'string') return;
    if (prior && BigInt(prior.revision) > BigInt(revision)) return;
    let state = prior;
    if (sealedKey) {
      const key = privateDecrypt({key:privateKey,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},
        Buffer.from(sealedKey,'base64')).toString('utf8');
      if (!apiKeyPattern.test(key)) throw new Error('收到的智谱 API Key 格式无效');
      let status;
      try {
        await probe(key,'glm-5.3-flash','只回复 OK。',fetch,{maxTokens:256,timeoutMs:15000});
        status = 'READY';
      } catch (error) {
        status = [401,403].includes(error.status) ? 'INVALID_KEY' : 'CHECK_FAILED';
      }
      state = {revision,status,checkedAt:now(),...(status === 'READY' && {key})};
      writeState(home,state);
    }
    if (state?.revision !== revision) return;
    const observation = revision + ':' + state.checkedAt;
    if (observation !== acknowledged) {
      await request({kind:'glmResult',revision,traceId,status:state.status});
      acknowledged = observation;
    }
  };
}
