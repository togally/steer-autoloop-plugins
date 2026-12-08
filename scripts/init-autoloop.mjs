// 角色参数确定原生 Autoloop 进程中的 Hub 和 Worker，已有业务配置由该实例继续维护。
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {hostname} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const role = process.argv[2];
if (!['engine','worker','both'].includes(role)) throw new Error('未知安装角色。');
const home = process.env.AGENT_AUTOLOOP_HOME;
const file = join(home,'config.json');
const needsHub = role !== 'worker';
const needsWorker = role !== 'engine';
if (existsSync(file)) {
  const previous = JSON.parse(readFileSync(file,'utf8'));
  if (Boolean(previous.hub) !== needsHub || Boolean(previous.worker) !== needsWorker) {
    throw new Error('现有 Autoloop 实例的角色与本次选择不同，已保留现有配置。');
  }
} else if (needsHub) {
  const app = join(home,'app');
  const {writeConfig,parseListen} = await import(pathToFileURL(join(app,'host/config.ts')).href);
  const listen = '127.0.0.1:' + (process.env.STEER_HUB_PORT || '3350');
  parseListen(listen);
  const {RULES_FILE} = await import(pathToFileURL(join(app,'host/home.ts')).href);
  if (!existsSync(RULES_FILE)) {
    writeFileSync(RULES_FILE, JSON.stringify({agents:{},channels:{},sources:{},rules:[]}) + '\n', {mode:0o600,flag:'wx'});
  }
  const {addKey} = await import(pathToFileURL(join(app,'host/runtime.ts')).href);
  const url = 'http://' + listen;
  const config = {url,hub:{listen,publicUrl:url},owner:addKey('owner','owner')};
  if (needsWorker) {
    const name = hostname().toLowerCase().replace(/\.local$/, '').replace(/[^a-z0-9-]/g, '-').replace(/^[^a-z]+/, '') || 'this-machine';
    config.worker = {name,key:addKey('worker',name)};
  }
  writeConfig(config);
}
// 远端纯 Worker 的配置由 MQTT 接入流程提交，避免启动未登记的 Worker 或写入远程 HTTP 地址。
