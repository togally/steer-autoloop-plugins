import assert from 'node:assert/strict';
import {constants,createPublicKey,publicEncrypt} from 'node:crypto';
import {mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createGlmSynchronizer,verifiedGlmKey} from '../steer-engine-management/glm-provider.mjs';

test('Worker 自动解密并校验新版本，已校验版本不会重复调用',async t=>{
  const home = mkdtempSync(join(tmpdir(),'steer-glm-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const sent = [];
  const keys = ['fixture-key-one','fixture-key-two'];
  let revision = '1';
  let probes = 0;
  let currentTime = 1000;
  const synchronize = createGlmSynchronizer(home, async packet=>{
    sent.push(packet);
    if (packet.kind === 'glmResult') return {ok:true};
    const glm = {revision,traceId:'fixture-trace'};
    if (packet.knownRevision !== revision) {
      const key = createPublicKey({key:Buffer.from(packet.publicKey,'base64'),format:'der',type:'spki'});
      glm.sealedKey = publicEncrypt({key,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},
        Buffer.from(keys[Number(revision)-1])).toString('base64');
    }
    return {glm};
  }, async key=>{
    probes++;
    assert.equal(key,keys[Number(revision)-1]);
    if (revision === '2') throw Object.assign(new Error('无效 Key'),{status:401});
  },()=>currentTime);

  await synchronize();
  assert.equal(verifiedGlmKey(home),'fixture-key-one');
  assert.equal(statSync(join(home,'steer-node','glm','global-settings.json')).mode & 0o777,0o600);
  await synchronize();
  assert.equal(probes,1);
  assert.equal(sent.filter(item=>item.kind === 'glmResult').length,1);
  revision = '2';
  currentTime += 1000;
  await synchronize();
  assert.equal(probes,2);
  assert.throws(()=>verifiedGlmKey(home),/尚未通过验证/);
  assert.equal(sent.at(-1).status,'INVALID_KEY');
  assert.ok(!JSON.stringify(sent).includes('fixture-key'));
});
