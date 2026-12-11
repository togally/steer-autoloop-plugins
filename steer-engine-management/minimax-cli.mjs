import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmdirSync,rmSync,statSync,symlinkSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {verifiedMiniMaxDirectory} from './model-provider.mjs';

const home = resolve(process.env.AGENT_AUTOLOOP_HOME || join(homedir(),'.agent-autoloop'));
const tools = join(home,'steer-tools','minimax');
const active = join(tools,'current');
const data = join(home,'steer-node','minimax');
const modelId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const registry = 'https://registry.npmjs.org';
const packageName = '@minimax-ai/code';
const binary = dir => join(dir,'bin','mcode');
const version = dir => execFileSync(binary(dir),['--version'],{encoding:'utf8',timeout:10000}).trim();

const releaseCheckInterval = 24 * 60 * 60 * 1000;
const releaseRetryInterval = 10 * 60 * 1000;
const releaseProbeTimeout = 30000;
const npmInstallTimeout = 240000;

function distributionVersion(directory) {
  const manifest = join(directory,'lib','node_modules',packageName,'package.json');
  const installed = JSON.parse(readFileSync(manifest,'utf8'));
  if (installed.name !== packageName) throw new Error('MiniMax Code 安装包名称不符');
  return installed.version;
}

function latestVersion() {
  const result = execFileSync('npm',['view',packageName,'dist-tags.latest','--registry',registry,'--json'],{
    encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:releaseProbeTimeout,
  });
  const target = JSON.parse(result);
  if (typeof target !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(target)) {
    throw new Error('MiniMax Code 官方版本格式无效');
  }
  return target;
}

function useReleaseLock(directory) {
  const lock = join(directory,'.release-lock');
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (Date.now() - statSync(lock).mtimeMs < releaseRetryInterval) {
      throw new Error('MiniMax Code 已有安装或升级任务在运行');
    }
    // 安装与探测设有超时，超过重试周期的空锁可在进程意外退出后收回。
    rmdirSync(lock);
    mkdirSync(lock);
  }
  return () => rmdirSync(lock);
}

function install() {
  mkdirSync(tools,{recursive:true,mode:0o700});
  const unlock = useReleaseLock(tools);
  try {
    const target = latestVersion();
    if (isCurrent(target)) {
      console.log('MiniMax Code 已是当前版本 ' + target);
      return;
    }
    activateRelease(target);
  } finally {
    unlock();
  }
}

function isCurrent(target) {
  try {
    return distributionVersion(active) === target && Boolean(version(active));
  } catch {
    return false;
  }
}

function activateRelease(target) {
  const release = mkdtempSync(join(tools,'release-'));
  const link = join(release,'.current');
  let activated = false;
  try {
    execFileSync('npm',[
      'install','--global','--prefix',release,'--registry',registry,'--ignore-scripts=false','--include=optional',
      '--allow-scripts=@minimax-ai/code,better-sqlite3',packageName + '@' + target,
    ],{stdio:'inherit',timeout:npmInstallTimeout});
    const installed = version(release);
    if (distributionVersion(release) !== target) throw new Error('MiniMax Code 下载版本不符');
    const probe = join(release,'.probe');
    execFileSync(binary(release),['provider','list','--json'],{
      env:{...environment(),MINIMAX_DATA_DIR:probe},stdio:'pipe',timeout:releaseProbeTimeout,
    });
    rmSync(probe,{recursive:true,force:true});
    symlinkSync(release,link,'dir');
    renameSync(link,active);
    activated = true;
    console.log('MiniMax Code ' + installed);
  } finally {
    if (!activated) rmSync(release,{recursive:true,force:true});
  }
}

export async function maintainMiniMaxRuntime(workerHome, signal, log) {
  while (!signal.aborted) {
    let wait = releaseCheckInterval;
    try {
      const child = spawn(process.execPath,[fileURLToPath(import.meta.url),'install'],{
        env:{...process.env,AGENT_AUTOLOOP_HOME:workerHome,PATH:[dirname(process.execPath),process.env.PATH].join(':')},
        stdio:'ignore',signal,
      });
      const [code] = await once(child,'close');
      if (code !== 0) throw new Error('安装检查失败');
    } catch {
      if (signal.aborted) return;
      log('MiniMax Code 自动安装或更新未完成，10 分钟后重试。');
      wait = releaseRetryInterval;
    }
    await delay(wait,undefined,{signal}).catch(() => {});
  }
}

function environment(directory = data) {
  const region = process.env.MAVIS_REGION;
  return {
    HOME:homedir(), PATH:[dirname(process.execPath),'/usr/bin','/bin','/usr/sbin','/sbin'].join(':'),
    LANG:process.env.LANG || 'en_US.UTF-8', MINIMAX_DATA_DIR:directory, DO_NOT_TRACK:'1',
    ...(region && {MAVIS_REGION:region}),
  };
}

function configure() {
  const key = process.env.STEER_MINIMAX_API_KEY;
  if (!key) throw new Error('请在本机设置 STEER_MINIMAX_API_KEY 后再配置 MiniMax Code');
  process.umask(0o077);
  setProvider(active,data,key);
  console.log('已保存 MiniMax API 配置');
}

function setProvider(tool, directory, key) {
  mkdirSync(directory,{recursive:true,mode:0o700});
  chmodSync(directory,0o700);
  execFileSync(binary(tool),['provider','set-minimax-key','--api-key-env','MCODE_PROVIDER_API_KEY'],{
    env:{...environment(directory),MCODE_PROVIDER_API_KEY:key},stdio:['ignore','pipe','pipe'],timeout:30000,
  });
}

export function hasMiniMaxRuntime(workerHome) {
  return existsSync(binary(join(workerHome,'steer-tools','minimax','current')));
}

export async function verifyMiniMaxKey(workerHome, key, revision) {
  const tool = join(workerHome,'steer-tools','minimax','current');
  const root = join(workerHome,'steer-node','minimax');
  mkdirSync(root,{recursive:true,mode:0o700});
  const stage = mkdtempSync(join(root,'.verify-'));
  try {
    setProvider(tool,stage,key);
    await execute(stage,'','只回复 STEER_MINIMAX_OK，不使用工具。',true,{tool,directory:stage,verify:true});
    const destination = join(root,'global-' + revision);
    rmSync(destination,{recursive:true,force:true});
    renameSync(stage,destination);
  } finally {
    rmSync(stage,{recursive:true,force:true});
  }
}

async function execute(cwd, model, prompt, raw, {
  tool = active, directory = verifiedMiniMaxDirectory(home), verify = false,
} = {}) {
  if (model && !modelId.test(model)) throw new Error('MiniMax 模型 ID 格式无效');
  // 官方 API Key provider 的模型名由 MiniMax Code 解析，默认值保留在该节点配置中。
  const args = ['exec','--cwd',cwd,'--permission','smart','--output-format','json','--input','-',
    ...(raw ? ['--mode','lightweight','--timeout','45s'] : []),
    ...(model ? ['--model','minimax/' + model] : [])];
  const child = spawn(binary(realpathSync(tool)),args,{cwd,env:environment(directory),stdio:['pipe','pipe','ignore'],
    ...(raw && {timeout:50000})});
  child.stdin.on('error',() => {});
  child.stdin.end(prompt);
  const exited = once(child,'close');
  const output = [];
  let size = 0;
  for await (const chunk of child.stdout) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) {
      child.kill();
      throw new Error('MiniMax Code 输出超过上限');
    }
    output.push(chunk);
  }
  const [code] = await exited;
  let result;
  try {
    result = JSON.parse(Buffer.concat(output).toString('utf8'));
  } catch {
    throw new Error('MiniMax Code 未返回任务结果，退出码 ' + (code ?? '未知'));
  }
  if (code !== 0 || result.status !== 'succeeded' || typeof result.output !== 'string') {
    const details = result.error?.code;
    const reason = /^[A-Z][A-Z_0-9]{1,63}$/.test(details ?? '') ? details
      : {timeout:'请求超时',cancelled:'调用已取消',limit_exceeded:'超过执行限制'}[result.status] ?? '调用失败';
    const failure = new Error('MiniMax Code ' + reason + '，退出码 ' + (code ?? '未知'));
    const status = result.error?.status;
    if (status === 401 || status === 403) failure.status = status;
    throw failure;
  }
  if (verify) return;
  if (raw && result.output.trim() !== 'STEER_MINIMAX_OK') throw new Error('MiniMax Code 冒烟测试返回了意外内容');
  console.log(raw ? JSON.stringify({output:result.output,model:result.model,usage:result.usage}) : result.output);
}


if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}

async function main() {
  try {
    const [action, model = '', requested, prompt = ''] = process.argv.slice(2);
    if (action === 'install' || action === 'upgrade') install();
    else if (action === 'version') console.log(version(active));
    else if (action === 'configure') configure();
    else if (action === 'test') await execute(process.cwd(),model,'只回复 STEER_MINIMAX_OK，不使用工具。',true);
    else if (action === 'run') {
      const {launchSettings,prepareJob,withAutoloopContext} = await import('./worker-runtime.mjs');
      const {cwd} = await prepareJob(launchSettings(home),requested,{codexIsolation:false});
      await execute(cwd,model === '-' ? '' : model,withAutoloopContext(home,prompt),false);
    } else throw new Error('用法：steer.sh minimax install|upgrade|configure|version|test [模型 ID]');
  } catch (error) {
    // 避免 npm、Provider 或上游错误带出的凭据进入 Worker 日志。
    console.error(error.status === undefined ? error.message : 'MiniMax Code 操作失败，退出码 ' + (error.status ?? '未知'));
    process.exitCode = 1;
  }
}
