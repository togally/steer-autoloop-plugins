// Autoloop 插件只有同步 command 钩子。最小接线允许受管插件指定启动脚本的安全 cwd，
// 并让原生 Worker 密钥认证读取实时配置。上游更新若改变接线位置，安装立即停止。
import {randomUUID} from 'node:crypto';
import {chmodSync,existsSync,mkdirSync,readFileSync,realpathSync,renameSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {execFileSync} from 'node:child_process';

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
const shellAnchor = '    const login = [process.env.SHELL ?? "/bin/sh", "-lc", \'exec /bin/sh "$AGENT_AUTOLOOP_COMMAND"\'];';
const shellHook = `    const login = steerCodex
      ? ["/bin/sh", command]
      : [process.env.SHELL ?? "/bin/sh", "-lc", 'exec /bin/sh "$AGENT_AUTOLOOP_COMMAND"'];`;

function replace(content, anchor, replacement, file) {
  if (content.includes(replacement)) return content;
  if (content.split(anchor).length !== 2) throw new Error('Autoloop 版本的接线位置不匹配：' + file);
  return content.replace(anchor,replacement);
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
  ],[hubAnchor,hubHook]);
}

let runtime;
const adapter = join(home,'plugins/codex/agent.ts');
const adapterSource = readFileSync(join(import.meta.dirname,'runtime-codex-agent.ts'),'utf8');
if (settings.worker) {
  const codexPath = process.env.STEER_CODEX_BIN || previous.codex ||
    execFileSync('/bin/sh',['-c','command -v codex'],{encoding:'utf8'}).trim();
  if (!isAbsolute(codexPath)) throw new Error('STEER_CODEX_BIN 必须指向 Codex 的绝对路径');
  const codex = realpathSync(codexPath);
  const codexHome = resolve(process.env.STEER_CODEX_HOME || previous.codexHome || process.env.CODEX_HOME || join(homedir(),'.codex'));
  execFileSync(codex,['--version'],{stdio:['ignore','inherit','inherit']});
  runtime = {appHome:app,codex,codexHome};
  if (existsSync(adapter) && readFileSync(adapter,'utf8') !== adapterSource) {
    const installed = readFileSync(adapter,'utf8');
    if (!installed.startsWith('// Installed as plugins/codex/agent.ts.')) {
      throw new Error('现有 Codex 本机 adapter 已被定制，须人工合并再安装');
    }
  }
  patch('worker/agents.ts',[
    '  command(turn: Turn): string[];',
    '  command(turn: Turn): string[];\n  launchCwd?(): string;',
  ]);
  patch('worker/worker.ts',
    [cwdAnchor,cwdHook],
    ['      cwd,\n      model: agent.model,','      cwd: adapter.launchCwd ? rule.cwd : cwd,\n      model: agent.model,'],
    [shellAnchor,shellHook]);
  patch('host/up.ts',[
    'import path from "node:path";','import path from "node:path";\nimport { pathToFileURL } from "node:url";',
  ],[watchAnchor,watchHook]);
}
if (!settings.hub && !settings.worker) throw new Error('Autoloop 实例没有引擎或 Worker');

for (const name of ['worker-runtime-relay.mjs','worker-runtime.mjs','run-worker-codex.mjs','directory-operations.mjs','workers.mjs']) {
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
  if (!existsSync(localFile) && !existsSync(initialRoot)) mkdirSync(initialRoot,{mode:0o700});
  if (process.platform === 'linux') {
    write(join(home,'steer-node/runtime-bin/bwrap'),readFileSync(join(import.meta.dirname,'worker-bwrap.sh')),0o700);
  }
  write(adapter,adapterSource);
  write(localFile,JSON.stringify(runtime,null,2) + '\n');
  chmodSync(localFile,0o600);
}
console.log('Steer 运行入口已安装。请通过本机现有服务方式重启 Autoloop。');
