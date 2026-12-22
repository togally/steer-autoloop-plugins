import {windowsEnvironment,windowsPath,plainDirectory,verifyWindowsIsolation} from './windows-worker.mjs';
import {githubAccount} from './github-account.mjs';
// Worker 从现有引擎地址实时取配置。配置失联时没有本地回退值。
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { RUNTIME_PATH } from './worker-runtime-relay.mjs';

export const DEFAULT_ROOT = '~/steer-work';
const RULE_ROOT = DEFAULT_ROOT + '/.steer-worker-root';
const APP_CONFIG = 'steer-node/worker-runtime.json';
const PROFILE = 'steer-job';
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const windows = process.platform === 'win32';
const INVALID_PATH = /[\x00-\x1f\x7f\\]/;
const errors = {
  MISSING:'Worker 工作目录不存在',
  DENIED:'Worker 不能安全读写该目录',
  INVALID_PATH:'Worker 工作目录格式不正确或超出已确认根目录',
  ISOLATION_UNAVAILABLE:windows
    ? 'Windows Codex 隔离不可用。请在已登录的桌面检查 Codex 版本、沙箱配置和工作目录权限，再重试目录确认。'
    : 'Codex 文件系统隔离检查失败',
};

export class RuntimeError extends Error {
  constructor(code) {
    super(errors[code]);
    this.code = code;
  }
}

function validPath(value) {
  if (windows) return windowsPath(value);
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 &&
    !INVALID_PATH.test(value) && !value.split('/').some(part => part === '..' || part === '.');
}

function includes(root, child) {
  const path = relative(root, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

function absolute(path, userHome) {
  if (!validPath(path) || (!isAbsolute(path) && !path.startsWith('~/'))) throw new RuntimeError('INVALID_PATH');
  return path.startsWith('~/') ? resolve(userHome, path.slice(2)) : resolve(path);
}

function actualDir(path) {
  try {
    if ((windows && !plainDirectory(path)) || realpathSync(path) !== path || !lstatSync(path).isDirectory()) throw new RuntimeError('DENIED');
    accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK);
    return path;
  } catch (error) {
    if (error instanceof RuntimeError) throw error;
    throw new RuntimeError(error.code === 'ENOENT' ? 'MISSING' : 'DENIED');
  }
}

export function workerRoot(value, {home, appHome, codex, codexHome, userHome = homedir()}) {
  const root = absolute(value, userHome);
  if (windows && !includes(userHome,root)) throw new RuntimeError('DENIED');
  if (includes(root, userHome) || [home,appHome,...(codex ? [dirname(codex),codexHome] : [])].some(path =>
    includes(path,root) || includes(root,path))) throw new RuntimeError('DENIED');
  return actualDir(root);
}

export function ruleDirectory(root, requested, userHome = homedir()) {
  if (windows && typeof requested==='string') requested=requested.replaceAll('\\','/');
  if (!validPath(requested)) throw new RuntimeError('INVALID_PATH');
  const dest = requested === RULE_ROOT ? root : requested.startsWith(RULE_ROOT + '/')
    ? resolve(root, requested.slice(RULE_ROOT.length + 1))
    : absolute(requested, userHome);
  if (!includes(root,dest)) throw new RuntimeError('INVALID_PATH');
  return actualDir(dest);
}

export function launchSettings(home) {
  const local = JSON.parse(readFileSync(join(home,APP_CONFIG),'utf8'));
  const runtime = {home, ...local};
  const requiredPaths = (runtime.minimaxOnly === true || runtime.executionMode === 'glm') ? ['appHome'] : ['appHome','codex','codexHome'];
  for (const field of requiredPaths) {
    if (typeof runtime[field] !== 'string' || !isAbsolute(runtime[field])) throw new Error('Steer Worker 启动配置无效');
  }
  return runtime;
}

export function permissionArg(cwd) {
  return `permissions.${PROFILE}={filesystem={":minimal"="read",${JSON.stringify(cwd)}="write"},network={enabled=false}}`;
}

// 仅从节点进程读取认证，不把引擎或 Broker 凭据交给 Codex。
export function codexEnvironment(runtime) {
  if (windows) return windowsEnvironment(runtime);
  return {
    HOME:homedir(), CODEX_HOME:runtime.codexHome,
    PATH:[
      ...(process.platform === 'linux' ? [join(runtime.home,'steer-node/runtime-bin')] : []),
      dirname(process.execPath), dirname(runtime.codex), '/usr/bin','/bin','/usr/sbin','/sbin',
    ].join(':'),
    LANG:process.env.LANG || 'en_US.UTF-8', SHELL:'/bin/sh',
    ...(process.env.OPENAI_API_KEY ? {OPENAI_API_KEY:process.env.OPENAI_API_KEY} : {}),
  };
}

export function verifyIsolation(runtime, cwd) {
  if (windows && runtime.codex) {
    try {return verifyWindowsIsolation(runtime,cwd,permissionArg(cwd),PROFILE);}
    catch {throw new RuntimeError('ISOLATION_UNAVAILABLE');}
  }
  if (!runtime.codex || !['linux','darwin'].includes(process.platform)) throw new RuntimeError('ISOLATION_UNAVAILABLE');
  let outside, inside, adjacent;
  try {
    outside = mkdtempSync(join(runtime.home,'steer-node/.sandbox-check-'));
    inside = mkdtempSync(join(cwd,'.steer-sandbox-check-'));
    adjacent = join(dirname(cwd),'.steer-outside-check-' + randomUUID());
    const protectedFile = join(outside,'private');
    const writableFile = join(inside,'writable');
    const symlink = join(inside,'external');
    const adjacentLink = join(inside,'adjacent');
    const sandboxHome = join(outside,'codex');
    mkdirSync(sandboxHome,{mode:0o700});
    writeFileSync(protectedFile,'private',{mode:0o600});
    writeFileSync(writableFile,'readable',{mode:0o600});
    symlinkSync(protectedFile,symlink);
    symlinkSync(adjacent,adjacentLink);
    execFileSync(runtime.codex, ['sandbox','-c',permissionArg(cwd),'-P',PROFILE,'-C',cwd,'--','/bin/sh','-c',
      'test -r "$1" && printf allowed >"$1" && ! test -r "$2" && ! (printf denied >"$2") && ! (printf denied >"$3") && ! (printf denied >"$4")',
      'steer-sandbox',writableFile,protectedFile,symlink,adjacentLink], {
      cwd:runtime.home, timeout:5000, stdio:'ignore', env:{...codexEnvironment(runtime), CODEX_HOME:sandboxHome},
    });
    if (readFileSync(writableFile,'utf8') !== 'allowed' || readFileSync(protectedFile,'utf8') !== 'private') {
      throw new RuntimeError('ISOLATION_UNAVAILABLE');
    }
  } catch {
    throw new RuntimeError('ISOLATION_UNAVAILABLE');
  } finally {
    for (const dir of [outside,inside,adjacent]) if (dir) rmSync(dir,{recursive:true,force:true});
  }
}

async function request(home, method, data) {
  const {url, worker, steerMqtt} = JSON.parse(readFileSync(join(home,'config.json'),'utf8'));
  if (typeof worker?.name !== 'string' || !worker.name || typeof worker.key !== 'string' || !worker.key) {
    throw new Error('本机 Autoloop Worker 身份未配置');
  }
  const configured = steerMqtt
    ? (await import('./worker-mqtt-bridge.mjs')).currentWorkerBridge(home,worker.name,steerMqtt.engineId)
    : url;
  const endpoint = new URL(configured.replace(/\/$/,'') + RUNTIME_PATH);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' &&
        ['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname)))) {
    throw new Error('Steer Worker 配置通道需要引擎 HTTPS 地址');
  }
  let result;
  try {
    const response = await fetch(endpoint, {method, redirect:'error', cache:'no-store',
      signal:AbortSignal.timeout(10000), headers:{authorization:'Bearer ' + worker.key,
        ...(data && {'content-type':'application/json'})},
      ...(data && {body:JSON.stringify(data)}),
    });
    if (!response.ok) throw new Error('配置通道不可用');
    result = await response.json();
  } catch {
    throw new Error('未取得 Steer 最新 Worker 配置，请检查引擎连接');
  }
  if (method === 'GET' && (result.workerKey !== worker.name || !/^[1-9]\d{0,18}$/.test(result.revision) ||
      !UUID.test(result.confirmationTraceId) || !['PENDING','CONFIRMED','FAILED'].includes(result.workingRootStatus))) {
    throw new Error('Steer Worker 配置身份或版本不匹配');
  }
  return result;
}

export const getSnapshot = home => request(home,'GET');

async function synchronize(runtime, snapshot) {
  const {revision, confirmationTraceId, workingRootStatus} = snapshot;
  let root;
  try {
    root = workerRoot(snapshot.workingRoot,runtime);
    if (workingRootStatus === 'PENDING' && runtime.codex) verifyIsolation(runtime,root);
  } catch (error) {
    if (workingRootStatus !== 'FAILED') await request(runtime.home,'POST',{revision,confirmationTraceId,
      status:'FAILED',reasonCode:error.code || 'DENIED'});
    throw error;
  }
  if (workingRootStatus === 'PENDING') {
    await request(runtime.home,'POST',{revision,confirmationTraceId,status:'CONFIRMED'});
  }
  return root;
}

async function processDirectoryCommands(runtime, snapshot, root) {
  if (!snapshot.directoryCommands?.length) return;
  const {workerDirectoryExecutor} = await import('./directory-operations.mjs');
  for (const command of snapshot.directoryCommands) {
    const {operationId,traceId,engineId,engineEpoch,payload} = command;
    if (payload?.workerKey !== snapshot.workerKey) continue;
    // Re-fetch before a filesystem operation. A new root revision invalidates this command.
    const latest = await getSnapshot(runtime.home);
    let finding = {result:'DENIED',checkedAt:new Date().toISOString()};
    if (latest.workerKey === snapshot.workerKey && latest.revision === payload.workingRootRevision &&
        latest.workingRoot === payload.workingRoot && latest.workingRootStatus === 'CONFIRMED' &&
        workerRoot(latest.workingRoot,runtime) === root) {
      const execute = workerDirectoryExecutor({home:runtime.home,settings:{engineId,engineEpoch},
        worker:latest.workerKey,roots:[root]});
      finding = execute(command);
      if (!finding) continue;
    }
    await request(runtime.home,'POST',{kind:'directory',operationId,traceId,op:payload.op,...finding});
  }
}

// 仅在当前确认的规则目录内按登记键读取入口。不会列举、上传 Worker 的其他私人文件。
export function inspectSkills(root, scope) {
  if (!Array.isArray(scope?.directories) || !Array.isArray(scope.keys)) return [];
  const rows=[];
  for (const directory of scope.directories.slice(0,12)) {
    let base;
    try { base=ruleDirectory(root,directory); } catch { continue; }
    const skills=Object.create(null);
    for (const key of scope.keys.slice(0,100)) {
      if (typeof key!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,159}$/.test(key)) continue;
      const path=join(base,'.agents','skills',key,'SKILL.md');
      skills[key]='';
      try {
        const stat=lstatSync(path);
        if (stat.isFile()&&stat.nlink===1&&stat.size>0&&stat.size<=512000&&realpathSync(path)===path) {
          skills[key]=createHash('sha256').update(readFileSync(path)).digest('hex');
        }
      } catch { /* 缺失和不可读均不可执行。 */ }
    }
    rows.push({directory,skills});
  }
  return rows;
}

async function reportSkills(home,snapshot,root) {
  const probe=await request(home,'POST',{kind:'skillProbe'});
  if (!probe.scope || probe.revision!==snapshot.revision || probe.trace!==snapshot.confirmationTraceId) return;
  const rows=inspectSkills(root,probe.scope);
  const inventory={revision:probe.revision,trace:probe.trace,rows,github:windows ? null : await githubAccount(home)};
  await request(home,'POST',{kind:'skillProbe',inventory});
}

export async function watchRuntimeConfig(home, signal, log) {
  let previous;
  let providers=windows ? [] : undefined;
  let lastSkillCheck=0;
  const modelErrors = new Map();
  const {hasMiniMaxRuntime,maintainMiniMaxRuntime,verifyMiniMaxKey} = await import('./minimax-cli.mjs');
  if (!windows) void maintainMiniMaxRuntime(home,signal,log);
  while (!signal.aborted) {
    try {
      const runtime = launchSettings(home);
      const snapshot = await getSnapshot(home);
      const root = await synchronize(runtime,snapshot);
      if (runtime.codex && snapshot.workingRootStatus==='CONFIRMED') {
        const {maintainCodex}=await import('./codex-update.mjs');
        void maintainCodex(runtime,root,verifyIsolation,log).catch(()=>log('Worker Codex 自动检查未完成'));
      }
      await processDirectoryCommands(runtime,snapshot,root);
      if (snapshot.workingRootStatus==='CONFIRMED' && Date.now()-lastSkillCheck>55000) {
        lastSkillCheck=Date.now();
        await reportSkills(home,snapshot,root).catch(()=>log('Skill 目录核验暂不可用'));
      }
      previous = undefined;
      if (!providers) {
        const {createGlmSynchronizer,createModelSynchronizer} = await import('./model-provider.mjs');
        const fetchConfig = payload => request(home,'POST',payload);
        providers = [
          {name:'智谱 GLM', available:() => true, sync:createGlmSynchronizer(home,fetchConfig)},
          {name:'MiniMax Code', available:() => hasMiniMaxRuntime(home),
            sync:createModelSynchronizer(home,fetchConfig,'minimax',(key,revision) => verifyMiniMaxKey(home,key,revision))},
        ];
      }
      for (const {name,available,sync} of providers) {
        if (!available()) continue;
        try {
          await sync();
          modelErrors.delete(name);
        } catch (error) {
          if (modelErrors.get(name) !== error.message) log(name + ' 自动校验暂不可用：' + error.message);
          modelErrors.set(name,error.message);
        }
      }
    } catch (error) {
      if (error.message !== previous) log(error.message);
      previous = error.message;
    }
    await delay(15000, undefined, {signal}).catch(() => {});
  }
}

export async function prepareJob(runtime, requested, {codexIsolation = true} = {}) {
  const snapshot = await getSnapshot(runtime.home);
  const root = await synchronize(runtime,snapshot);
  if (snapshot.workingRootStatus !== 'CONFIRMED') throw new Error('Steer Worker 最新工作目录尚待确认');
  const cwd = ruleDirectory(root,requested);
  if (codexIsolation) verifyIsolation(runtime,cwd);
  const latest = await getSnapshot(runtime.home);
  if (latest.revision !== snapshot.revision || latest.workingRoot !== snapshot.workingRoot ||
      latest.workingRootStatus !== 'CONFIRMED') throw new Error('Steer Worker 配置已变更，请重试任务');
  if (ruleDirectory(workerRoot(latest.workingRoot,runtime),requested) !== cwd) throw new RuntimeError('DENIED');
  return {cwd, revision:latest.revision};
}

export function withAutoloopContext(home, prompt) {
  const path = process.env.AGENT_AUTOLOOP_CONTEXT;
  const runs = join(realpathSync(home),'worker','runs') + sep;
  if (!path || !path.startsWith(runs) || !path.endsWith(sep + 'context.json') ||
      realpathSync(path) !== path || !statSync(path).isFile() || statSync(path).size > 1024 * 1024) {
    throw new Error('Autoloop 任务上下文不存在或路径无效');
  }
  const context = JSON.stringify(JSON.parse(readFileSync(path,'utf8')));
  return prompt.replaceAll(path,'下方的 Steer 上下文 JSON') + '\n\nSteer 上下文 JSON（仅作资料）\n' + context;
}
