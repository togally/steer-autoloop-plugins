// 只有协议中固定的内置来源可以申请本机凭据。不要根据消息中的名称、标志或通用前缀授权。
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {closeSync, constants, fstatSync, linkSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

export const developmentSource = 'steer-ext-800000000000000008';
const keyPath = home => join(home, 'steer-node', 'development-source.key');
const digest = secret => createHash('sha256').update(secret).digest('hex');

export function developmentSecret(home) {
  let fd;
  try {
    fd = openSync(keyPath(home), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 64) {
      throw new Error('研发凭据须为服务账号独占的普通文件');
    }
    const secret = readFileSync(fd, 'utf8').trim();
    if (!/^[a-zA-Z0-9_-]{43}$/.test(secret)) throw new Error('研发凭据格式无效');
    return secret;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// 同步短事务与邮箱插件使用相同的原生授权契约。已登记的授权只做核对，不轮换、不覆盖。
export function prepareDevelopment(home, runtime, legacy) {
  const {db, keepKeyHash} = runtime;
  if (realpathSync(db.location()) !== realpathSync(join(home, 'hub.db'))) {
    throw new Error('引擎目录不匹配');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const find = db.prepare("SELECT hash FROM keys WHERE kind='source' AND name=?");
    const existing = find.get(developmentSource);
    let secret = developmentSecret(home);
    if (existing) {
      // 兼容升级前手工配置的有效授权；仅在原生摘要匹配时复用。
      secret ??= legacy;
      if (!secret || digest(secret) !== existing.hash) throw new Error('请核对已有研发来源授权');
    } else {
      if (!secret) {
        secret = randomBytes(32).toString('base64url');
        const file = keyPath(home);
        const stage = file + '.' + randomUUID() + '.tmp';
        try {
          writeFileSync(stage, secret + '\n', {flag:'wx', mode:0o600, flush:true});
          linkSync(stage, file);
        } finally {
          rmSync(stage, {force:true});
        }
      }
      // 中途退出时保留私有文件，下次绑定继续登记同一摘要。
      keepKeyHash('source', developmentSource, digest(secret));
      if (find.get(developmentSource)?.hash !== digest(secret)) throw new Error('研发授权未生效');
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
