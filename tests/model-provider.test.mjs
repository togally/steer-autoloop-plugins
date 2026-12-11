import assert from 'node:assert/strict';
import {constants,createCipheriv,createPublicKey,publicEncrypt,randomBytes} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createModelSynchronizer,verifiedMiniMaxDirectory} from '../steer-engine-management/model-provider.mjs';
import {verifyMiniMaxKey} from '../steer-engine-management/minimax-cli.mjs';

test('MiniMax 长 Key 经加密下发后由 CLI 校验，失败的新版本不会继续使用旧凭据', async t => {
  const home = mkdtempSync(join(tmpdir(),'steer-global-minimax-'));
  t.after(() => rmSync(home,{recursive:true,force:true}));
  const bin = join(home,'steer-tools','minimax','current','bin');
  mkdirSync(bin,{recursive:true});
  writeFileSync(join(bin,'mcode'), `#!/bin/sh
set -eu
case "$1" in
  provider)
    printf '%s' "$MCODE_PROVIDER_API_KEY" > "$MINIMAX_DATA_DIR/mock-key"
    ;;
  exec)
    case "$(cat "$MINIMAX_DATA_DIR/mock-key")" in
      valid-*) printf '{"status":"succeeded","output":"OK"}' ;;
      *) printf '{"status":"failed","error":{"status":401}}'; exit 1 ;;
    esac
    ;;
esac
`,{mode:0o700});
  let revision = '1';
  const valid = 'valid-' + 'x'.repeat(900);
  const reports = [];
  const sync = createModelSynchronizer(home, async packet => {
    assert.equal(packet.provider,'minimax');
    if (packet.kind === 'modelProviderResult') {
      reports.push(packet.status);
      return {ok:true};
    }
    const modelProvider = {revision,traceId:'fixture'};
    if (packet.knownRevision !== revision) {
      const key = createPublicKey({key:Buffer.from(packet.publicKey,'base64'),format:'der',type:'spki'});
      const sessionKey = randomBytes(32);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm',sessionKey,iv);
      const encoded = cipher.update(revision === '1' ? valid : 'invalid','utf8');
      modelProvider.sealedKey = publicEncrypt({key,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},
        sessionKey).toString('base64');
      modelProvider.iv = iv.toString('base64');
      modelProvider.ciphertext = Buffer.concat([encoded,cipher.final(),cipher.getAuthTag()]).toString('base64');
    }
    return {modelProvider};
  }, 'minimax', (key,version) => verifyMiniMaxKey(home,key,version));

  await sync();
  assert.equal(readFileSync(join(verifiedMiniMaxDirectory(home),'mock-key'),'utf8'),valid);
  assert.doesNotMatch(readFileSync(join(home,'steer-node','minimax','global-settings.json'),'utf8'),/valid-/);
  await sync();
  assert.deepEqual(reports,['READY']);
  revision = '2';
  await sync();
  assert.throws(() => verifiedMiniMaxDirectory(home),/尚未通过验证/);
  assert.deepEqual(reports,['READY','INVALID_KEY']);
});
