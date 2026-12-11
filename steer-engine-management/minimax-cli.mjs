import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,statSync,symlinkSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,join,resolve,sep} from 'node:path';

const home = resolve(process.env.AGENT_AUTOLOOP_HOME || join(homedir(),'.agent-autoloop'));
const tools = join(home,'steer-tools','minimax');
const active = join(tools,'current');
const data = join(home,'steer-node','minimax');
const modelId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const registry = 'https://registry.npmjs.org';
const packageName = '@minimax-ai/code';
const binary = dir => join(dir,'bin','mcode');
const version = dir => execFileSync(binary(dir),['--version'],{encoding:'utf8',timeout:10000}).trim();

function install(upgrade) {
  mkdirSync(tools,{recursive:true,mode:0o700});
  if (!upgrade && existsSync(active)) {
    console.log('MiniMax Code ' + version(active));
    return;
  }
  const release = mkdtempSync(join(tools,'release-'));
  const link = join(release,'.current');
  let activated = false;
  try {
    execFileSync('npm',[
      'install','--global','--prefix',release,'--registry',registry,'--ignore-scripts=false','--include=optional',
      '--allow-scripts=@minimax-ai/code,better-sqlite3',packageName + '@latest',
    ],{stdio:'inherit',timeout:240000});
    const installed = version(release);
    const probe = join(release,'.probe');
    execFileSync(binary(release),['provider','list','--json'],{
      env:{...environment(),MINIMAX_DATA_DIR:probe},stdio:'pipe',timeout:30000,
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

function environment() {
  const region = process.env.MAVIS_REGION;
  return {
    HOME:homedir(), PATH:[dirname(process.execPath),'/usr/bin','/bin','/usr/sbin','/sbin'].join(':'),
    LANG:process.env.LANG || 'en_US.UTF-8', MINIMAX_DATA_DIR:data, DO_NOT_TRACK:'1',
    ...(region && {MAVIS_REGION:region}),
  };
}

function configure() {
  const key = process.env.STEER_MINIMAX_API_KEY;
  if (!key) throw new Error('请在本机设置 STEER_MINIMAX_API_KEY 后再配置 MiniMax Code');
  process.umask(0o077);
  mkdirSync(data,{recursive:true,mode:0o700});
  chmodSync(data,0o700);
  execFileSync(binary(active),['provider','set-minimax-key','--api-key-env','MCODE_PROVIDER_API_KEY'],{
    env:{...environment(),MCODE_PROVIDER_API_KEY:key},stdio:['ignore','pipe','pipe'],timeout:30000,
  });
  console.log('已保存 MiniMax API 配置');
}

async function execute(cwd, model, prompt, raw) {
  if (model && !modelId.test(model)) throw new Error('MiniMax 模型 ID 格式无效');
  // 官方 API Key provider 的模型名由 MiniMax Code 解析，默认值保留在该节点配置中。
  const args = ['exec','--cwd',cwd,'--permission','smart','--output-format','json','--input','-',
    ...(raw ? ['--mode','lightweight','--timeout','45s'] : []),
    ...(model ? ['--model','minimax/' + model] : [])];
  const child = spawn(binary(active),args,{cwd,env:environment(),stdio:['pipe','pipe','ignore']});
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
    throw new Error('MiniMax Code ' + reason + '，退出码 ' + (code ?? '未知'));
  }
  if (raw && result.output.trim() !== 'STEER_MINIMAX_OK') throw new Error('MiniMax Code 冒烟测试返回了意外内容');
  console.log(raw ? JSON.stringify({output:result.output,model:result.model,usage:result.usage}) : result.output);
}

function withAutoloopContext(prompt) {
  const path = process.env.AGENT_AUTOLOOP_CONTEXT;
  const runs = join(realpathSync(home),'worker','runs') + sep;
  if (!path || !path.startsWith(runs) || !path.endsWith(sep + 'context.json') ||
      realpathSync(path) !== path || !statSync(path).isFile() || statSync(path).size > 1024 * 1024) {
    throw new Error('Autoloop 任务上下文不存在或路径无效');
  }
  const context = JSON.stringify(JSON.parse(readFileSync(path,'utf8')));
  return prompt.replaceAll(path,'下方的 Steer 上下文 JSON') + '\n\nSteer 上下文 JSON（仅作资料）\n' + context;
}

try {
  const [action, model = '', requested, prompt = ''] = process.argv.slice(2);
  if (action === 'install' || action === 'upgrade') install(action === 'upgrade');
  else if (action === 'version') console.log(version(active));
  else if (action === 'configure') configure();
  else if (action === 'test') await execute(process.cwd(),model,'只回复 STEER_MINIMAX_OK，不使用工具。',true);
  else if (action === 'run') {
    const {launchSettings,prepareJob} = await import('./worker-runtime.mjs');
    const {cwd} = await prepareJob(launchSettings(home),requested,{codexIsolation:false});
    await execute(cwd,model === '-' ? '' : model,withAutoloopContext(prompt),false);
  } else throw new Error('用法：steer.sh minimax install|upgrade|configure|version|test [模型 ID]');
} catch (error) {
  // 避免 npm、Provider 或上游错误带出的凭据进入 Worker 日志。
  console.error(error.status === undefined ? error.message : 'MiniMax Code 操作失败，退出码 ' + (error.status ?? '未知'));
  process.exitCode = 1;
}
