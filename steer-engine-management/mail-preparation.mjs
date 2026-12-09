import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {closeSync,constants,existsSync,fstatSync,linkSync,openSync,readFileSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';

const credentialName = 'steer-mail';
const nativeKinds = ['source','channel'];
const nativeKey = /^[A-Za-z0-9_-]{43}$/;
const hash = key => createHash('sha256').update(key).digest('hex');

export class MailPreparationError extends Error {}

function readCredentials(file) {
  let descriptor;
  try {
    descriptor = openSync(file,constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077)) {
      throw new Error('邮箱凭据文件不可安全读取');
    }
    const keys = JSON.parse(readFileSync(descriptor,'utf8'));
    if (!nativeKinds.every(kind => typeof keys[kind+'Key'] === 'string' && nativeKey.test(keys[kind+'Key']))) {
      throw new Error('邮箱凭据文件格式无效');
    }
    return keys;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new MailPreparationError('邮箱凭据文件须为当前服务账号所有的私有普通文件，且包含两把原生密钥');
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function hasMailObjects(rules) {
  return Boolean(rules?.sources?.['steer-mail'] && rules.sources['steer-mail-result'] && rules.channels?.['steer-mail']);
}

function writeAtomic(file, text, publish) {
  const stage = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(stage,text,{flag:'wx',mode:0o600,flush:true});
    publish(stage,file);
  } finally {rmSync(stage,{force:true});}
}

export function prepareMail(home, runtime) {
  const config = JSON.parse(readFileSync(join(home,'config.json'),'utf8'));
  const url = new URL(config.url);
  if (!config.hub || !['http:','https:'].includes(url.protocol) || !['127.0.0.1','localhost','[::1]'].includes(url.hostname)) {
    throw new MailPreparationError('邮箱能力需要本机 Autoloop 引擎');
  }
  const file = realpathSync(resolve(process.env.AGENT_AUTOLOOP_RULES || join(home,'rules.json')));
  const original = readFileSync(file,'utf8');
  runtime.parseRules(original);
  const rules = JSON.parse(original);
  let updated;
  if (!hasMailObjects(rules)) {
    const journal = join(home,'steer-node','release-state.json');
    if (existsSync(journal) && JSON.parse(readFileSync(journal,'utf8')).pending) {
      throw new MailPreparationError('引擎还有待确认的规则发布，完成后请重新运行安装');
    }
    rules.sources['steer-mail'] ??= {name:'邮箱'};
    rules.sources['steer-mail-result'] ??= {name:'邮箱草稿'};
    rules.channels ??= {};
    rules.channels['steer-mail'] ??= {name:'邮件待办'};
    updated = JSON.stringify(rules,null,2) + '\n';
    runtime.parseRules(updated);
  }

  const credentialFile = join(home,'steer-mail-credentials.json');
  const existingKeys = runtime.db.prepare("SELECT hash FROM keys WHERE kind=? AND name=?");
  const legacy = {
    sourceKey:process.env.STEER_MAIL_SOURCE_KEY,
    channelKey:process.env.STEER_MAIL_CHANNEL_KEY ?? config.channels?.[credentialName]?.key,
  };
  const keys = {};
  runtime.db.exec('BEGIN IMMEDIATE');
  try {
    const saved = readCredentials(credentialFile);
    for (const kind of nativeKinds) {
      const field = kind + 'Key';
      const existing = existingKeys.get(kind,credentialName);
      const provided = saved?.[field] ?? legacy[field];
      const invalid = provided !== undefined && (typeof provided !== 'string' || !nativeKey.test(provided));
      if (invalid || existing && (!provided || hash(provided) !== existing.hash)) {
        throw new MailPreparationError('已登记的邮箱凭据缺失或与原生授权不符，请提供原凭据后重试');
      }
      keys[field] = provided ?? randomBytes(32).toString('base64url');
    }
    // 先落盘，再登记摘要。中途中断后沿用同一份密钥。
    if (!saved) writeAtomic(credentialFile,JSON.stringify(keys)+'\n',linkSync);
    for (const kind of nativeKinds) {
      if (!existingKeys.get(kind,credentialName)) runtime.keepKeyHash(kind,credentialName,hash(keys[kind+'Key']));
    }
    runtime.db.exec('COMMIT');
  } catch (error) {
    runtime.db.exec('ROLLBACK');
    throw error;
  }

  if (updated) {
    if (readFileSync(file,'utf8') !== original) throw new MailPreparationError('规则文件已被修改，请重新运行安装');
    writeAtomic(file,updated,renameSync);
  }
  const reload = runtime.reloadRules(file);
  if (reload.problem || !hasMailObjects(runtime.rules)) throw new MailPreparationError('原生 Autoloop 尚未加载邮箱配置');
  return keys;
}
