// 通过本实例的原生管理通道启动上报，以本次 QoS 1 心跳回执确认接入进度。
import {execFileSync} from 'node:child_process';
import {matchesActivation} from './activation-receipt.mjs';
import {randomUUID} from 'node:crypto';
import {existsSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {startService} from './start-service.mjs';

const home = process.env.AGENT_AUTOLOOP_HOME;
const file = join(home,'config.json');
const config = JSON.parse(readFileSync(file,'utf8'));
if (!config.hub) throw new Error('引擎管理通道需要本机 Autoloop 引擎');
const cli = join(home,'app/bin/agent-autoloop.ts');
const plugin = 'steer-engine-management';
const channels = config.channels ??= {};
const matches = Object.keys(channels).filter(id => (channels[id].use ?? id) === plugin);
if (matches.length > 1 || (!matches.length && channels[plugin])) throw new Error('管理通道配置冲突，请核对 config.json');
const id = matches[0] ?? plugin;
const channel = channels[id] ??= {use:plugin};
if (!channel.key) channel.key = execFileSync(process.execPath,[cli,'key','new','channel',id],{encoding:'utf8'}).trim();
channel.releaseEnabled ??= true;
channel.mailEnabled = true;
channel.activationId = randomUUID();
channel.activationWorker = config.worker?.name ?? null;
const startedAt = Date.now();
const tmp = file+'.'+channel.activationId;
writeFileSync(tmp,JSON.stringify(config,null,2)+'\n',{mode:0o600,flag:'wx'});
renameSync(tmp,file);
console.log('正在启动 Autoloop 管理通道，等待首次 MQTT 上报…');
await startService(home);
const receipt = join(home,'steer-node/activation.json');
let lastError;
for (let i=0;i<90;i++) {
  if (existsSync(receipt)) {
    const ack = JSON.parse(readFileSync(receipt,'utf8'));
    if (ack.activationId === channel.activationId) {
      if (ack.error) {
        if (ack.error !== lastError) console.log(ack.error+'，正在等待平台同步授权…');
        lastError = ack.error;
        await delay(1000);
        continue;
      }
      if (ack.mailError) {
        console.error(ack.mailError);
        process.exit(1);
      }
      if (ack.mailReady !== true) {
        if (lastError !== 'mail') console.log('引擎已上报，等待原生邮箱配置及凭据确认…');
        lastError = 'mail';
        await delay(1000);
        continue;
      }
      if (!matchesActivation(ack,channel,startedAt)) {
        if (lastError !== 'worker') console.log('引擎已上报，等待本机 Worker '+channel.activationWorker+' 本次报到…');
        lastError = 'worker';
        await delay(1000);
        continue;
      }
      console.log('MQTT 已确认收到引擎 '+ack.engineId+' 的上报，客户端 '+ack.clientId+'，采集到 '+ack.workers+' 个 Worker。原生邮箱能力已就绪。');
      process.exit(0);
    }
  }
  await delay(1000);
}
console.error('90 秒内未确认引擎及所配置本机 Worker 本次上报。节点身份已保留，请检查平台权限同步服务和 Autoloop 日志，修正后重新运行脚本。');
process.exitCode=1;
