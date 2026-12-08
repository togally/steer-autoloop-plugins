// 同一个 Autoloop 服务先停后启。事务目录记录尚未确认的切换，供失败或中断后恢复。
import {execFileSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {readCode} from './code-input.mjs';
import {DatabaseSync} from 'node:sqlite';

const home = resolve(process.env.AGENT_AUTOLOOP_HOME);
const state = join(home,'steer-node');
const tx = join(home,'.steer-switch');
const rules = resolve(process.env.AGENT_AUTOLOOP_RULES || join(home,'rules.json'));
const config = join(home,'config.json');
const lock = new DatabaseSync(join(home,'.steer-switch.lock'));
const service = await import(pathToFileURL(join(home,'app/host/service.ts')).href);
const run = (file,args=[]) => execFileSync(process.execPath,[join(import.meta.dirname,file),...args],{stdio:'inherit'});
const activate = () => run('activate.mjs');

function stop() {
  service.removeService();
  service.stopUp();
  if (service.runningUp() || service.serviceRunning()) throw new Error('原服务仍在运行，已停止切换');
}

function archive() {
  const dir = mkdtempSync(join(home,'.steer-history-'));
  renameSync(tx,join(dir,'switch'));
}

function restore() {
  stop();
  const previous = join(tx,'previous');
  if (existsSync(previous)) {
    if (existsSync(state)) renameSync(state,join(tx,'candidate'));
    renameSync(previous,state);
  }
  copyFileSync(join(tx,'config.json'),config);
  copyFileSync(join(tx,'rules.json'),rules);
  activate();
  archive();
  console.log('原引擎已恢复上报。');
}

async function switchEngine() {
  if (existsSync(tx)) {
    restore();
    return;
  }
  const current = JSON.parse(readFileSync(join(state,'identity.json')));
  // 用户取消或空输入时，原服务应继续上报。
  const code = await readCode(8192);
  if (!code) throw new Error('未输入接入码，仍使用当前引擎');
  const staging = mkdtempSync(join(home,'.steer-preparing-'));
  copyFileSync(config,join(staging,'config.json'));
  copyFileSync(rules,join(staging,'rules.json'));
  renameSync(staging,tx);
  try {
    stop();
    renameSync(state,join(tx,'previous'));
    mkdirSync(state,{mode:0o700});
    execFileSync(process.execPath,[join(import.meta.dirname,'enroll.mjs'),...process.argv.slice(2),'--switch-from',current.engineId],
      {input:code,stdio:['pipe','inherit','inherit']});
    // 仅停用原引擎下发的规则；实例的端口、Worker、原生规则及任务库仍沿用。
    const journal = join(tx,'previous','release-state.json');
    if (existsSync(journal)) {
      const published = JSON.parse(readFileSync(journal));
      const names = new Set([...(published.names || []),...(published.pending?.names || [])]);
      const original = JSON.parse(readFileSync(rules));
      original.rules = original.rules.filter(rule => !names.has(rule.name));
      writeFileSync(rules,JSON.stringify(original,null,2)+'\n');
    }
    activate();
    archive();
  } catch (error) {
    console.error('切换未完成，正在恢复原引擎。');
    restore();
    throw error;
  }
}

try {
  // OS 关闭进程连接时释放排他锁，异常退出后可以安全重试。
  lock.exec('BEGIN EXCLUSIVE');
  await switchEngine();
} catch (error) {
  console.error(error.code === 'ERR_SQLITE_ERROR' ? '另一个切换操作正在运行或锁文件不可用' : error.message);
  process.exitCode=1;
} finally {
  lock.close();
}
