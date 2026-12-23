// Lab 独占配置和会话存储。节点只提供本机 CLI 路径、沙箱选项与已登录身份，不连接 Steer。
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,realpathSync,statSync} from 'node:fs';
import {homedir} from 'node:os';
import {delimiter,dirname,isAbsolute,join,relative,resolve,sep,win32} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {windowsEnvironment,windowsSandboxArgs} from '../windows-worker.mjs';

const windows=process.platform==='win32';
const digest=s=>createHash('sha256').update(s).digest('hex');
const disabled=['apps','hooks','plugins','remote_plugin','browser_use','computer_use','skill_mcp_dependency_install',
  'shell_snapshot','multi_agent','multi_agent_v2','goals','memories','image_generation','code_mode','skill_search'];

function below(root,path){
  const part=relative(root,path);
  return !isAbsolute(part) && part!=='..' && !part.startsWith('..'+sep);
}

// npm 入口直接找 JS 文件，不执行或解析 .cmd 的内容。不允许经 shell 拼接参数。
export function windowsCommand(bin,script,exists=existsSync) {
  if(!win32.isAbsolute(bin) || !/^[a-z]:\\/i.test(bin)) throw Error('Codex 需要本地绝对路径');
  if(!script && /\.exe$/i.test(bin)) return [bin,[]];
  if(!script && /\.[cm]?js$/i.test(bin)) script=bin;
  if(!script && /\.cmd$/i.test(bin)){
    const base=win32.dirname(bin);
    script=[win32.join(base,'node_modules','@openai','codex','bin','codex.js'),
      win32.join(base,'..','@openai','codex','bin','codex.js')].find(exists);
  }
  if(!script || !/^[a-z]:\\/i.test(script) || !/\.[cm]?js$/i.test(script) || !exists(script))
    throw Error('请指定原生 codex.exe 或 npm 的 codex.cmd');
  return [process.execPath,[script]];
}

function localRuntime(env){
  let installed={};
  if(windows&&!env.STEER_CODEX_BIN){
    const config=join(homedir(),'.steer-worker','steer-node','worker-runtime.json');
    if(existsSync(config)) installed=JSON.parse(readFileSync(config,'utf8'));
  }
  const names=windows?['codex.exe','codex.cmd']:['codex'];
  const found=(env.PATH??env.Path??'').split(delimiter).filter(isAbsolute)
    .flatMap(dir=>names.map(name=>join(dir,name))).find(existsSync);
  const bin=env.STEER_CODEX_BIN || (installed.codex && existsSync(installed.codex) ? installed.codex : found);
  if(!bin || !isAbsolute(bin) || !statSync(bin,{throwIfNoEntry:false})?.isFile()) throw Error('未找到 Codex CLI，请检查 STEER_CODEX_BIN 或 PATH');
  const loginHome=env.STEER_CODEX_HOME||env.CODEX_HOME||installed.codexHome||join(homedir(),'.codex');
  const cmd=windows?windowsCommand(bin,env.STEER_CODEX_SCRIPT||(installed.codex===bin ? installed.codexScript : undefined))
    :/\.[cm]?js$/i.test(bin)?[process.execPath,[bin]]:[bin,[]];
  return {bin,cmd,loginHome,windowsSandbox:env.STEER_WINDOWS_SANDBOX||installed.windowsSandbox};
}

function credentials(file){
  // CLI 登录信息只发给本机 app-server 的标准输入，不进入 argv、环境、任务提示词或报错。
  try{
    const {tokens,OPENAI_API_KEY}=JSON.parse(readFileSync(file,'utf8'));
    if(tokens?.access_token && tokens.account_id)
      return {type:'chatgptAuthTokens',accessToken:tokens.access_token,chatgptAccountId:tokens.account_id};
    if(OPENAI_API_KEY) return {type:'apiKey',apiKey:OPENAI_API_KEY};
  }catch{}
  throw Error('未找到本机 Codex 登录，请先执行 codex login 并核对 STEER_CODEX_HOME');
}

function sandboxEnvironment(runtime,home,codexHome,env){
  const child={HOME:home,CODEX_HOME:codexHome,LANG:'en_US.UTF-8'};
  if(windows){
    const {PATH,SystemRoot,WINDIR,ComSpec,PATHEXT}=windowsEnvironment({codex:runtime.bin},env);
    return {...child,PATH,SystemRoot,WINDIR,ComSpec,PATHEXT,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,TEMP:home,TMP:home};
  }
  return {...child,SHELL:'/bin/sh',PATH:[dirname(process.execPath),dirname(runtime.bin),'/usr/local/bin',
    '/opt/homebrew/bin','/usr/bin','/bin','/usr/sbin','/sbin'].join(':')};
}

function command(cwd,readOnly,sandbox,skipSkills,childEnv){
  // 只向工具提供受控的系统命令和 Node 路径，避免继承登录环境或引入任务目录。
  const bins=windows?[dirname(process.execPath),join(childEnv.SystemRoot,'System32'),
    childEnv.SystemRoot,join(childEnv.SystemRoot,'System32','WindowsPowerShell','v1.0')]:
    [dirname(process.execPath),'/usr/bin','/bin'];
  const path=bins.filter(bin=>isAbsolute(bin)&&!bin.includes(delimiter)&&!below(cwd,bin)).join(delimiter);
  // macOS 最小只读沙箱无法读取 Node 默认配置。沿用前端离线自测设置，仅限断网工具子进程。
  const offline=process.platform==='darwin'?',OPENSSL_CONF="/dev/null"':'';
  // 委派由 Worker 按角色和读写范围创建会话。内置派生会继承主线程的只读权限。
  const conf=['agents.max_depth=0','model_provider="steer-lab"',
    'model_providers.steer-lab={name="OpenAI",wire_api="responses",requires_openai_auth=true,supports_websockets=false}',
    'cli_auth_credentials_store="ephemeral"','history.persistence="none"','approval_policy="never"',
    'default_permissions="steer-lab"','permissions.steer-lab={filesystem={":minimal"="read",'+JSON.stringify(cwd)+
      '="'+(readOnly?'read':'write')+'"},network={enabled=false}}',
    'project_doc_max_bytes=0','web_search="disabled"','mcp_servers={}','allow_login_shell=false',
    'shell_environment_policy.inherit="none"',`shell_environment_policy.set={PATH=${JSON.stringify(path)}${offline}}`];
  const projects=[];
  for(let dir=cwd;;dir=dirname(dir)){
    projects.push(JSON.stringify(dir)+'={trust_level="untrusted"}');
    if(dir===dirname(dir)) break;
  }
  conf.push('projects={'+projects.join(',')+'}');
  return [...sandbox,'app-server','--stdio','--strict-config',...conf.flatMap(c=>['-c',c]),
    ...(skipSkills?['--enable','skip_host_skill_discovery']:[]),...disabled.flatMap(d=>['--disable',d])];
}

export function localServer(cwd,env,readOnly){
  if(!cwd || !isAbsolute(cwd) || !statSync(cwd,{throwIfNoEntry:false})?.isDirectory()) throw Error('任务目录不存在或不是绝对路径');
  cwd=realpathSync.native(cwd);
  const runtime=localRuntime(env),authFile=join(runtime.loginHome,'auth.json');
  const lab=resolve(env.STEER_LAB_HOME||join(homedir(),'.steer-lab'),'codex');
  if(below(cwd,lab)||below(lab,cwd)||below(cwd,runtime.loginHome)||below(runtime.loginHome,cwd)||
      below(cwd,runtime.bin)||below(cwd,homedir())) throw Error('任务目录必须独立于 CLI、身份和会话目录');
  const login=credentials(authFile);
  const key=digest(JSON.stringify([cwd,login.type,login.chatgptAccountId||login.apiKey]));
  const home=join(lab,key),codexHome=join(home,'state');
  mkdirSync(codexHome,{recursive:true,mode:0o700});
  if(below(cwd,realpathSync.native(codexHome))||below(cwd,realpathSync.native(authFile)))
    throw Error('任务目录与会话目录不可重叠');
  const [bin,prefix]=runtime.cmd;
  const childEnv=sandboxEnvironment(runtime,home,codexHome,env);
  const options={env:childEnv,cwd:home,windowsHide:true};
  const sandbox=windows?windowsSandboxArgs(runtime):[];
  const flags=spawnSync(bin,[...prefix,'features','list'],{...options,stdio:['ignore','pipe','ignore'],encoding:'utf8',timeout:2500});
  const skipSkills=flags.status===0 && /^skip_host_skill_discovery\s/m.test(flags.stdout);
  const args=command(cwd,readOnly,sandbox,skipSkills,childEnv);
  const model=env.STEER_LAB_MODEL||undefined;
  if(model && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(model)) throw Error('模型名称无效');
  const child=spawn(bin,[...prefix,...args],{...options,detached:!windows,stdio:['pipe','pipe','ignore']});
  function kill(){
    if(!child.pid || child.exitCode!==null || child.signalCode!==null) return;
    if(windows){
      const result=spawnSync(join(childEnv.SystemRoot,'System32','taskkill.exe'),['/PID',String(child.pid),'/T','/F'],
        {...options,stdio:'ignore',timeout:3000});
      if(result.status!==0) child.kill();
    } else {
      try{process.kill(-child.pid,'SIGKILL');}catch{}
    }
  }
  return {child,cwd,login,model,kill};
}
