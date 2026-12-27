// 用固定版本在临时目录准备完整节点。正式身份始终留在原目录，不参与代码替换。
import {execFileSync} from 'node:child_process';
import {cpSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,
  renameSync,rmdirSync,rmSync,writeFileSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';

const upstream='bfa6d79d09ab60c410337ffe579de8475edb721d';
const source='https://github.com/KKKKhazix/agent-autoloop.git';
const plugin='steer-engine-management';
const read=file=>JSON.parse(readFileSync(file,'utf8'));
const load=(dir,file)=>import(pathToFileURL(join(dir,file)).href);
const managed=['app','plugins','manage.mjs','steer-node/worker-runtime.json'];
const run=(program,args,env=process.env)=>execFileSync(program,args,{stdio:'inherit',windowsHide:true,env});

export async function idle(home) {
  const state=join(home,'steer-node'), runs=join(home,'worker','runs');
  const pending=join(state,'worker-preparing'), file=join(home,'up.pid');
  const pid=()=>existsSync(file)?readFileSync(file,'utf8').trim():'';
  const before=pid();
  if (before && !/^[1-9]\d*$/.test(before)) throw Error('无法核对节点进程');
  for(let i=0;i<=65;i++) {
    const preparing=before && existsSync(pending) && readdirSync(pending).some(n=>n.startsWith(before+'-'));
    if (existsSync(runs) && readdirSync(runs).some(n=>existsSync(join(runs,n,'entry.json'))))
      throw Error('还有执行中的任务，请等到本轮结束');
    if (pid()!==before) throw Error('进程已变化，请检查状态后重试');
    if (!preparing) return;
    await delay(1000);
  }
  throw Error('Worker 正在领取任务，请稍后重试');
}

// 所有 rename 在同一卷内进行。恢复失败时保留上个版本，不清理备份。
export async function activate(home,stage,{stop,start,running}) {
  const binding=join('plugins',plugin,'lab','existing.mjs');
  if(existsSync(join(home,binding))&&!existsSync(join(stage,binding)))
    throw Error('当前节点支持已有仓库绑定，待装版本缺少该能力。已保留原节点，请使用兼容版本。');
  const backup=mkdtempSync(join(home,'.backup-'));
  const prior=[],installed=[];
  let starting=false;
  try {
    if (running) await stop();
    for (const file of managed) {
      const target=join(home,file),saved=join(backup,file);
      mkdirSync(dirname(saved),{recursive:true});
      if(existsSync(target)){renameSync(target,saved);prior.push(file);}
      renameSync(join(stage,file),target);
      installed.push(file);
    }
    starting=true;
    await start();
  } catch (error) {
    try {
      if (starting) await stop();
      for (const file of installed.reverse()) renameSync(join(home,file),join(stage,file));
      for (const file of prior.reverse()) renameSync(join(backup,file),join(home,file));
      if (running) await start();
    } catch {
      throw Error('自动恢复未完成，请保留节点目录并核对备份 '+backup);
    }
    throw error;
  }
  rmSync(backup,{recursive:true,force:true});
}

// Windows 在全新暂存目录生成 runtime，旧设置只从原节点读取。
export function leadAccessSetting(prior,choice){
  if(choice===undefined)return prior.formalLeadAccess===true?'1':'0';
  if(choice==='on'||choice==='off')return choice==='on'?'1':'0';
  throw Error('正式主岗权限请选择 on 或 off');
}

async function prepare(stage,home,check,choice) {
  const app=join(stage,'app'), dest=join(stage,'plugins',plugin);
  const git=(...args)=>run('git.exe',['-c','core.autocrlf=false','-c','core.longpaths=true','-c','advice.detachedHead=false',...args]);
  git('init','--quiet',app);
  git('-C',app,'fetch','--quiet','--depth=1',source,upstream);
  git('-C',app,'checkout','--quiet','--detach',upstream);
  const {privateDirectory}=await load(app,'host/files.ts');
  privateDirectory(home);
  privateDirectory(join(home,'steer-node'));
  privateDirectory(stage);
  const {commandLine,findOnPath}=await load(app,'host/command.ts');
  const npm=findOnPath('npm',['.cmd','.exe']);
  if(!npm) throw Error('请安装包含 npm 的 Node.js 24 或更高版本');
  cpSync(join(import.meta.dirname,'..',plugin),dest,{recursive:true,filter:p=>!p.endsWith('node_modules')});
  run(...commandLine([npm,'ci','--prefix',dest,'--omit=dev','--ignore-scripts','--no-audit','--no-fund']));
  cpSync(import.meta.filename,join(stage,'manage.mjs'));
  const previous=join(home,'steer-node','worker-runtime.json');
  const prior=existsSync(previous)?read(previous):{};
  const cli=process.env.STEER_CODEX_BIN || prior.codex || findOnPath('codex',['.exe','.cmd']);
  if(!cli) throw Error('找不到 Codex CLI，请安装 @openai/codex 并执行 codex login');
  const env={...process.env,AGENT_AUTOLOOP_HOME:stage,STEER_AUTOLOOP_APP_HOME:app,
    STEER_WORKER_RUNTIME:'codex',STEER_CODEX_BIN:cli,
    STEER_FORMAL_LEAD_ACCESS:leadAccessSetting(prior,choice),
    STEER_CODEX_HOME:process.env.STEER_CODEX_HOME || prior.codexHome || process.env.CODEX_HOME || join(homedir(),'.codex'),
    STEER_WINDOWS_SANDBOX:process.env.STEER_WINDOWS_SANDBOX || prior.windowsSandbox || 'mxc'};
  mkdirSync(join(stage,'steer-node'));
  // 只选择原生 Worker 接线，不复制正式接入信息。此临时配置不会用于启动。
  writeFileSync(join(stage,'config.json'),JSON.stringify({worker:{}}),{flag:'wx'});
  run(process.execPath,[join(dest,'install-worker-runtime.mjs')],env);
  const file=join(stage,'steer-node','worker-runtime.json');
  const runtime=read(file);
  runtime.appHome=join(home,'app');
  if(runtime.formalLeadAccess!==(env.STEER_FORMAL_LEAD_ACCESS==='1'))throw Error('正式主岗权限未按选择写入');
  console.log(runtime.formalLeadAccess?'正式主岗可联网、使用 Git 并读写本单工作区':'正式主岗使用默认只读离线配置');
  writeFileSync(file,JSON.stringify(runtime,null,2)+'\n');
  await load(dest,'worker-mqtt-bridge.mjs');
  // 替换正在运行的节点之前，用候选包与当前 Windows 账号验证真实交互。
  const {probeBrowser}=await load(dest,'lab/browser-check.mjs');
  const ready=await probeBrowser();
  if(ready.status!=='pass')throw Error(ready.summary);
  console.log(ready.summary);
  const {codexCommand,windowsEnvironment}=await load(dest,'windows-worker.mjs');
  const {workerRoot,verifyIsolation}=await load(dest,'worker-runtime.mjs');
  if (!check) {
    mkdirSync(join(homedir(),'steer-work'),{recursive:true});
    const root=workerRoot('~/steer-work',{...runtime,home});
    try {
      execFileSync(...codexCommand(runtime,['login','status']),{env:windowsEnvironment(runtime),stdio:'ignore',
        timeout:15000,windowsHide:true});
    } catch {throw Error('未确认 Codex 登录。请在当前 Windows 账号下执行 codex login 后重试。');}
    verifyIsolation({...runtime,home},root);
    const {probeWindowsReview}=await load(dest,'lab/codex-local.mjs');
    probeWindowsReview(runtime,stage);
    console.log('独立审查已验证文件可读且不可写');
  }
  return dest;
}

async function control(home,action,options) {
  const state=join(home,'steer-node');
  const file=join(home,'config.json');
  const settings=existsSync(file)?read(file):null;
  if (settings && (settings.hub || settings.owner || !settings.worker || !settings.steerMqtt))
    throw Error('现有目录不属于独立 Steer Worker，已保留原配置');
  const current=join(home,'plugins',plugin);
  const installed=existsSync(join(home,'manage.mjs'));
  const native=async()=>load(home,'app/host/service.ts');
  const running=installed && (await native()).serviceRunning();
  if (installed && !running && action!=='status' && (await native()).runningUp()!==null)
    throw Error('检测到独立启动的实例，请先在原终端停止它');
  if (action==='status') {
    console.log(running?'后台任务已启动':'后台任务未运行');
    if (installed) run(process.execPath,[join(current,'worker-enroll.mjs'),'--status']);
    return;
  }
  const stop=async()=>{
    const service=await native();
    service.removeService();
    if (service.runningUp()!==null || service.serviceRunning()) throw Error('原实例仍在运行，停止切换');
  };
  const start=async()=>{
    const {startService}=await load(current,'start-service.mjs');
    const {waitForWorker}=await load(current,'worker-enroll.mjs');
    const since=Date.now();
    await startService(home);
    const mqtt=read(file).steerMqtt;
    if(!await waitForWorker(home,mqtt,75,since)) throw Error('未收到本轮引擎在线确认，请检查网络和 logs/up.log');
    console.log('已确认 Worker '+mqtt.workerKey+' 在线，所属引擎 '+mqtt.engineId+'。请在管理台确认工作目录。');
  };
  if (action==='start' && running) return control(home,'status',options);
  const lock=join(state,'upgrade.lock');
  mkdirSync(lock);
  let stage;
  try {
    if (action!=='setup' && action!=='check') {
      if(!installed || !settings) throw Error('请先安装并接入 Worker');
      await idle(home);
      return await (action==='stop'?stop():start());
    }
    stage=mkdtempSync(join(home,'.stage-'));
    const dest=await prepare(stage,home,action==='check',options['formal-lead-access']);
    if(action==='check') {
      console.log('已核对依赖、上游接线及插件加载。未登录、未接入、未启动服务或验证 Codex 沙箱。');
      return;
    }
    if(!settings) {
      const args=[join(dest,'worker-enroll.mjs')];
      if (options.engine) args.push('--engine',options.engine);
      if (options.name) args.push('--name',options.name);
      run(process.execPath,args);
      if(!read(file).steerMqtt) throw Error('未取得正式 Worker 身份');
    } else if ((options.engine && settings.steerMqtt.engineId!==options.engine) ||
        (options.name && settings.worker.name!==options.name)) throw Error('已登记，不能通过升级更换引擎或身份');
    await idle(home);
    await activate(home,stage,{start,stop,running});
  } finally {
    rmdirSync(lock);
    if(stage) rmSync(stage,{recursive:true,force:true});
  }
}

async function main() {
  const {positionals,values}=parseArgs({allowPositionals:true,options:{engine:{type:'string'},name:{type:'string'},'formal-lead-access':{type:'string'}}});
  const action=positionals[0] || 'status';
  if (process.platform!=='win32' || Number(process.versions.node.split('.')[0])<24)
    throw Error('需要原生 Windows 和 Node.js 24 或更高版本');
  if (positionals.length>1 || !['setup','check','status','stop','start','restart'].includes(action))
    throw Error('请选择 setup、check、status、start、stop 或 restart');
  const check=action==='check';
  if(values['formal-lead-access']!==undefined&&!check&&action!=='setup')throw Error('请通过安装入口调整正式主岗权限');
  if ((check || action==='setup') && import.meta.filename.endsWith('manage.mjs')) throw Error('请使用 install.ps1 重新安装或检查');
  const home=check?mkdtempSync(join(realpathSync.native(tmpdir()),'Steer 检查 ')):join(homedir(),'.steer-worker');
  try {
    const marker=join(home,'steer-node','windows-worker');
    if(existsSync(home) && (!lstatSync(home).isDirectory() || realpathSync.native(home)!==home ||
        (readdirSync(home).length && !existsSync(marker)))) throw Error('请核对专用的 .steer-worker 目录，拒绝接管已有文件或链接');
    if (existsSync(marker) && (!lstatSync(marker).isFile() || readFileSync(marker,'utf8')!=='1' ||
        !lstatSync(dirname(marker)).isDirectory() || realpathSync.native(dirname(marker))!==dirname(marker)))
      throw Error('无法确认节点目录，请检查链接和安装标记');
    if(!existsSync(marker)) {
      if(!check && action!=='setup') throw Error('请先安装 Worker');
      mkdirSync(dirname(marker),{recursive:true});
      writeFileSync(marker,'1',{flag:'wx'});
    }
    process.env.AGENT_AUTOLOOP_HOME=home;
    await control(home,action,values);
  } finally {
    if (check) rmSync(home,{recursive:true,force:true});
  }
}
if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error=>{
    console.error('Steer Worker 操作未完成。'+(error.status!==undefined?'请检查上一条提示、依赖和 Codex 登录状态。':error.message));
    process.exitCode=1;
  });
}
