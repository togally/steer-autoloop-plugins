// Autoloop 插件只有同步 command 钩子。最小接线允许受管插件指定启动脚本的安全 cwd，
// 并让原生 Worker 密钥认证读取实时配置。上游更新若改变接线位置，安装立即停止。
import {randomUUID} from 'node:crypto';
import {chmodSync,existsSync,mkdirSync,readFileSync,realpathSync,renameSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

const hubAnchor = '      const answer = await runtime.handle(request);';
const hubHook = `      const steer = join(HOME, "plugins/steer-engine-management/worker-runtime-relay.mjs");
      const answer =
        new URL(request.url).pathname === "/v1/steer/worker-runtime" && existsSync(steer)
          ? await (await import(pathToFileURL(steer).href)).serveWorkerRuntime(request, (await import("./runtime.ts")).whose)
          : await runtime.handle(request);`;
const watchAnchor = '    jobs.push(keepRunning(say, () => worker.run(stop.signal), stop.signal));';
const watchHook = watchAnchor + `
    if (existsSync(path.join(HOME, "steer-node/worker-runtime.json"))) {
      const control = await import(pathToFileURL(path.join(HOME, "plugins/steer-engine-management/worker-runtime.mjs")).href);
      jobs.push(control.watchRuntimeConfig(HOME, stop.signal, say));
    }`;
const cwdAnchor = '    const cwd = rule.cwd.replace(/^~(?=[/\\\\])/, homedir());';
const cwdHook = `    const steerCodex = agent.use === "codex" && existsSync(path.join(HOME, "steer-node/worker-runtime.json"));
    if (steerCodex && !adapter.launchCwd) throw new Error("Steer Codex 隔离运行器未加载");
    const ruleCwd = rule.cwd.replace(/^~(?=[/\\\\])/, homedir());
    const cwd = adapter.launchCwd?.() ?? ruleCwd;`;
const basicCwd = '    const cwd = adapter.launchCwd?.() ?? ruleCwd;';
const minimaxCwd = `    const steerMinimax = agent.use === "command" && agent.command?.[3] === "steer-minimax";
    const cwd = steerMinimax ? HOME : adapter.launchCwd?.() ?? ruleCwd;`;
// 已发布的 MiniMax 接线也曾以两行条件写入，旧实例升级时按同一逻辑识别。
const wrappedMinimaxCwd = minimaxCwd.replace('steerMinimax = agent.use', 'steerMinimax =\n      agent.use');
const managedCwd = `    const steerManagedCommand =
      agent.use === "command" && ["steer-minimax","steer-glm"].includes(agent.command?.[3] ?? "");
    const cwd = steerManagedCommand ? HOME : adapter.launchCwd?.() ?? ruleCwd;`;
const shellAnchor = '    const login = [process.env.SHELL ?? "/bin/sh", "-lc", \'exec /bin/sh "$AGENT_AUTOLOOP_COMMAND"\'];';
const shellHook = `    const login = steerCodex
      ? ["/bin/sh", command]
      : [process.env.SHELL ?? "/bin/sh", "-lc", 'exec /bin/sh "$AGENT_AUTOLOOP_COMMAND"'];`;
const nativeWorker = `type VerifiedWorker = { name: string; credentialSha256: string };

function callFrom(services: Services, request: Request, verifiedWorker?: VerifiedWorker) {`;
const nativeKey = `const keyHolder = (call: Call, kind: string) => {
  const verified = kind === "worker" ? call.verifiedWorker : undefined;
  if (!verified) return whose(call.view, kind, call.token);
  const registered = call.view.get("keys", \`worker:\${verified.name}\`);
  return registered?.hash === verified.credentialSha256 ? verified.name : null;
};`;
const originalWorkerLaunch = '    const worker = createWorker({ hub: hubClient(config.url, key), name, capacity, unreachable, log: say });';
const mqttWorkerLaunch = `    const mqttSettings = (config as typeof config & { steerMqtt?: object }).steerMqtt;
    const mqttBridge = mqttSettings
      ? await import(pathToFileURL(path.join(HOME, "plugins/steer-engine-management/worker-mqtt-bridge.mjs")).href)
      : undefined;
    const url = mqttBridge ? await mqttBridge.startWorkerMqttBridge({home:HOME, config, signal:stop.signal, log:say}) : config.url;
    const worker = createWorker({ hub: hubClient(url, key), name, capacity, unreachable, log: say });`;

// 通过本机桥领取时，还要在返回前完成受管仓库的检出和核验。仅为有容量的这一条请求增加预算。
const previousMqttLaunch = mqttWorkerLaunch;
const budgetedLaunch = previousMqttLaunch.replace('hubClient(url, key)', 'hubClient(url, key, !!mqttBridge)');
const clientSignature = 'export function hubClient(url: string, key: string) {';
const workRequest = 'return call("GET", `/v1/work?${new URLSearchParams(query)}`, { timeout: wait + 30 });';

function replace(content, anchor, replacement, file) {
  if (content.includes(replacement)) return content;
  const candidates = Array.isArray(anchor) ? anchor : [anchor];
  const matching = candidates.filter(candidate => content.split(candidate).length === 2);
  if (matching.length !== 1) throw new Error('Autoloop 版本的接线位置不匹配：' + file);
  return content.replace(matching[0],replacement);
}

function write(file, content, mode=0o600) {
  mkdirSync(dirname(file),{recursive:true,mode:0o700});
  const staging = file + '.' + randomUUID();
  writeFileSync(staging,content,{mode,flag:'wx'});
  renameSync(staging,file);
}

const home = realpathSync(process.env.AGENT_AUTOLOOP_HOME || join(homedir(),'.agent-autoloop'));
const app = realpathSync(process.env.STEER_AUTOLOOP_APP_HOME || join(home,'app'));
const settings = JSON.parse(readFileSync(join(home,'config.json'),'utf8'));
const localFile = join(home,'steer-node','worker-runtime.json');
const previous = existsSync(localFile) ? JSON.parse(readFileSync(localFile,'utf8')) : {};
const changes = [];
function patch(file, ...substitutions) {
  const full = join(app,file);
  const original = readFileSync(full,'utf8');
  let content = original;
  for (const [anchor,replacement] of substitutions) content = replace(content,anchor,replacement,file);
  changes.push({file,full,original,content});
}

if (settings.hub) {
  patch('host/http.ts',[
    'import { createServer } from "node:http";',
    `import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { HOME } from "./home.ts";`,
  ],[hubAnchor,hubHook],[
    '  const runtime = makeHandler(commit);',
    '  const runtime = makeHandler(commit);\n  (globalThis as any)[Symbol.for("steer.autoloop.mqtt-worker")] = { handle: runtime.handle, native: () => import("./runtime.ts") };',
  ]);
  patch('kernel/http.ts',[
    'function callFrom(services: Services, request: Request) {',nativeWorker,
  ],[
    'return { services, request, url, token, now, view, rules: configuration(view) };',
    'return { services, request, url, token, now, view, verifiedWorker, rules: configuration(view) };',
  ],[
    'const keyHolder = (call: Call, kind: string) => whose(call.view, kind, call.token);',nativeKey,
  ],[
    '  const { services, request, url, token } = call;','  const { services, request, url } = call;',
  ],[
    '    if (!whose(services.view(), "worker", token)) throw new AuthError("密钥已失效");',
    '    if (keyHolder({ ...call, view: services.view() }, "worker") !== worker) throw new AuthError("密钥已失效");',
  ],[
    '  return async function handle(request: Request): Promise<Response> {\n    const call = callFrom(services, request);',
    '  return async function handle(request: Request, verifiedWorker?: VerifiedWorker): Promise<Response> {\n    const call = callFrom(services, request, verifiedWorker);',
  ]);
}

let runtime;
const adapter = join(home,'plugins/codex/agent.ts');
const adapterSource = readFileSync(join(import.meta.dirname,'runtime-codex-agent.ts'),'utf8');
if (settings.worker) {
  runtime = {appHome:app};
  const mode = process.env.STEER_WORKER_RUNTIME || previous.executionMode ||
    (previous.minimaxOnly === true ? 'minimax' : 'codex');
  if (process.platform==='win32' && mode!=='codex') throw Error('Windows Worker 当前只支持 Codex');
  if (mode === 'minimax' || mode === 'glm') {
    runtime.executionMode = mode;
    if (mode === 'minimax') runtime.minimaxOnly = true;
  } else {
    const access = process.env.STEER_FORMAL_LEAD_ACCESS;
    if (access !== undefined && !['0','1'].includes(access))
      throw Error('STEER_FORMAL_LEAD_ACCESS 只能是 1 或 0');
    runtime.formalLeadAccess = mode === 'codex' && (access === undefined ? previous.formalLeadAccess === true : access === '1');
    let windowsCli;
    if (process.platform==='win32') {
      windowsCli=await import(pathToFileURL(join(app,'host/command.ts')).href);
      runtime.windowsSandbox=process.env.STEER_WINDOWS_SANDBOX || previous.windowsSandbox || 'mxc';
      if (!['mxc','elevated'].includes(runtime.windowsSandbox)) throw Error('请使用 mxc 或已配置的 elevated 沙箱');
    }
    const codexPath = process.env.STEER_CODEX_BIN || previous.codex ||
      (windowsCli ? windowsCli.findOnPath('codex',['.exe','.cmd']) || '' :
      execFileSync('/bin/sh',['-c','command -v codex'],{encoding:'utf8'}).trim());
    if (!isAbsolute(codexPath)) throw new Error('STEER_CODEX_BIN 必须指向 Codex 的绝对路径');
    const codex = realpathSync(codexPath);
    const codexHome = resolve(process.env.STEER_CODEX_HOME || previous.codexHome || process.env.CODEX_HOME || join(homedir(),'.codex'));
    let bin=codex;
    if (windowsCli) {
      const [program,argv]=windowsCli.commandLine([codex]);
      if (argv.length) {
        if (argv.length!==1 || !/\.[cm]?js$/i.test(argv[0])) throw Error('请指定原生 codex.exe 或 npm 的 codex.cmd');
        runtime.codexScript=realpathSync(argv[0]);
        bin=process.execPath;
      } else if (!/\.exe$/i.test(program)) throw Error('未找到原生 Codex CLI');
      else bin=realpathSync(program);
    }
    execFileSync(bin,[...(runtime.codexScript?[runtime.codexScript]:[]),'--version'],{stdio:['ignore','inherit','inherit']});
    Object.assign(runtime,{codex:runtime.codexScript ? codex : bin,codexHome});
    if (existsSync(adapter) && readFileSync(adapter,'utf8') !== adapterSource) {
      const installed = readFileSync(adapter,'utf8');
      if (!installed.startsWith('// Installed as plugins/codex/agent.ts.')) {
        throw new Error('现有 Codex 本机 adapter 已被定制，须人工合并再安装');
      }
    }
  }
  patch('worker/agents.ts',[
    '  command(turn: Turn): string[];',
    '  command(turn: Turn): string[];\n  launchCwd?(): string;',
  ]);
  // Accept both stock workers and previously installed versions without removing isolation checks.
  const priorDispatch = `    const argv = adapter.command(turn);
    if (steerCodex) log("Codex 派单 " + JSON.stringify({
      run: entry.job.run, turn: entry.turn, agentId: agent.id, model: turn.model ?? null, effort: turn.effort ?? null
    }));`;
  const policyCwd = `    const loadPolicy = process.getBuiltinModule("module").createRequire(import.meta.url);
    const policyFile = path.join(HOME, "plugins/steer-engine-management/worker-launch.cjs");
    const installed = existsSync(path.join(HOME, "steer-node/worker-runtime.json"));
    const policy = installed || existsSync(policyFile)
      ? loadPolicy(policyFile)(agent, adapter, installed)
      : { managed: false, direct: false, logPrefix: null };
    const ruleCwd = rule.cwd.replace(/^~(?=[/\\\\])/, homedir());
    const cwd = policy.managed ? HOME : adapter.launchCwd?.() ?? ruleCwd;`;
  const originalDispatch = '    const argv = adapter.command(turn);';
  const workerText = readFileSync(join(app,'worker/worker.ts'),'utf8');
  patch('worker/worker.ts',
    [[cwdAnchor,cwdHook,...[minimaxCwd,wrappedMinimaxCwd,managedCwd].map(v=>cwdHook.replace(basicCwd,v))],policyCwd],
    [['      cwd,\n      model: agent.model,','      cwd: adapter.launchCwd ? rule.cwd : cwd,\n      model: agent.model,',
      '      cwd: steerMinimax || adapter.launchCwd ? rule.cwd : cwd,\n      model: agent.model,',
      '      cwd: steerManagedCommand || adapter.launchCwd ? rule.cwd : cwd,\n      model: agent.model,'],
      '      cwd: policy.managed || adapter.launchCwd ? rule.cwd : cwd,\n      model: agent.model,'],
    [workerText.includes(priorDispatch) ? priorDispatch : originalDispatch,priorDispatch.replace('if (steerCodex) log("Codex 派单 "', 'if (policy.logPrefix) log(policy.logPrefix')],
    [[shellAnchor,shellHook,shellHook.replace('steerCodex','steerCodex || steerMinimax'),
      shellHook.replace('steerCodex','steerCodex || steerManagedCommand')],shellHook.replace('steerCodex','policy.direct')]);
  patch('host/up.ts',[
    'import path from "node:path";','import path from "node:path";\nimport { pathToFileURL } from "node:url";',
  ],[watchAnchor,watchHook],[[originalWorkerLaunch,previousMqttLaunch],budgetedLaunch]);
  patch('protocol/client.ts',
    [clientSignature,clientSignature.replace('key: string)', 'key: string, steerBridge = false)')],
    [workRequest,workRequest.replace('wait + 30','wait + (steerBridge && capacity ? 120 : 30)')]);
}
if (!settings.hub && !settings.worker) throw new Error('Autoloop 实例没有引擎或 Worker');

for (const name of ['worker-launch.cjs','windows-worker.mjs','codex-update.mjs','github-account.mjs','worker-runtime-relay.mjs','worker-runtime.mjs','run-worker-codex.mjs','minimax-cli.mjs','glm-cli.mjs','glm-provider.mjs','model-provider.mjs','directory-operations.mjs','workers.mjs',
  'worker-mqtt-bridge.mjs','worker-mqtt-transport.mjs','worker-preparation.mjs']) {
  const source = join(import.meta.dirname,name);
  const dest = join(home,'plugins','steer-engine-management',name);
  if (source !== dest) write(dest,readFileSync(source));
}
for (const {file,full,original,content} of changes) {
  if (original === content) continue;
  const backup = join(home,'steer-node','upstream-before-runtime',file);
  if (!existsSync(backup)) write(backup,original);
  write(full,content,0o644);
}
if (runtime) {
  const initialRoot = join(homedir(),'steer-work');
  if (process.platform!=='win32' && !existsSync(localFile) && !existsSync(initialRoot)) mkdirSync(initialRoot,{mode:0o700});
  if (process.platform === 'linux') {
    write(join(home,'steer-node/runtime-bin/bwrap'),readFileSync(join(import.meta.dirname,'worker-bwrap.sh')),0o700);
  }
  if (runtime.codex) write(adapter,adapterSource);
  write(localFile,JSON.stringify(runtime,null,2) + '\n');
  chmodSync(localFile,0o600);
}
console.log('Steer 运行入口已安装。请通过本机现有服务方式重启 Autoloop。');
