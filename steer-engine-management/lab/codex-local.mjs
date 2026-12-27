// Lab 独占配置和会话存储。节点只提供本机 CLI 路径、沙箱选项与已登录身份，不连接 Steer。
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {delimiter,dirname,isAbsolute,join,relative,resolve,sep,win32} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {codexCommand,windowsEnvironment,windowsSandboxArgs} from '../windows-worker.mjs';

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

// Git for Windows 在 MXC 下解析深层工作目录时需要遍历父目录。盘符只指向本单工作区。
function taskDrive(cwd,env){
  const subst=join(env.SystemRoot,'System32','subst.exe');
  const run=(...args)=>spawnSync(subst,args,{cwd:env.SystemRoot,windowsHide:true,stdio:'ignore',timeout:5000}).status===0;
  const target=statSync(cwd,{bigint:true});
  for(const letter of 'ZYXWVUTSRQPONMLKJIHG'){
    const drive=letter+':';
    if(existsSync(drive+'\\')||!run(drive,cwd))continue;
    function release(){
      process.off('exit',release);
      try{
        const current=statSync(drive+'\\',{bigint:true,throwIfNoEntry:false});
        if(current?.ino!==target.ino||current.dev!==target.dev||run(drive,'/D'))return;
      }catch{}
      console.warn('未能解除本轮任务盘符 '+drive);
    }
    process.once('exit',release);
    return {root:drive+'\\',release};
  }
  throw Error('无法为主岗分配独立工作盘符，请核对空闲盘符');
}

function shellPolicy(cwd,childEnv,leadAccess=false,drive){
  // 工具只使用受控程序目录，不继承登录环境或搜索任务目录。
  const bins=windows?[dirname(process.execPath),join(childEnv.SystemRoot,'System32'),
    childEnv.SystemRoot,join(childEnv.SystemRoot,'System32','WindowsPowerShell','v1.0')]:
    [dirname(process.execPath),'/usr/bin','/bin'];
  if(windows&&leadAccess)bins.push(join(process.env.ProgramFiles||'C:\\Program Files','Git','cmd'));
  const path=bins.filter(bin=>isAbsolute(bin)&&!bin.includes(delimiter)&&!below(cwd,bin)).join(delimiter);
  // macOS 最小只读沙箱无法读取 Node 默认配置。沿用前端离线自测设置，仅限断网工具子进程。
  const offline=process.platform==='darwin'?',OPENSSL_CONF="/dev/null"':'';
  // App Server 的环境与其命令子进程是两层。MXC 在启动命令之前检查 SYSTEMROOT。
  const policy={PATH:path};
  if(leadAccess){
    policy.GIT_TERMINAL_PROMPT='0';
    policy.GIT_CONFIG_NOSYSTEM='1';
    if(windows){
      const work=drive?.root||cwd;
      Object.assign(policy,{
        GCM_INTERACTIVE:'never',GIT_CONFIG_GLOBAL:'NUL',GIT_CONFIG_COUNT:'2',
        GIT_CONFIG_KEY_0:'http.sslBackend',GIT_CONFIG_VALUE_0:'schannel',
        GIT_CONFIG_KEY_1:'core.longpaths',GIT_CONFIG_VALUE_1:'true',
        PATHEXT:'.COM;.EXE;.BAT;.CMD',COMSPEC:childEnv.ComSpec,WINDIR:childEnv.SystemRoot,
        STEER_TASK_ROOT:work,HOME:work,TEMP:work,TMP:work
      });
    }
  }
  if(windows)policy.SYSTEMROOT=childEnv.SystemRoot;
  const values=Object.entries(policy).map(([key,value])=>key+'='+JSON.stringify(value)).join(',');
  return ['shell_environment_policy.inherit="none"',`shell_environment_policy.set={${values}${offline}}`];
}
function permission(cwd,readOnly,leadAccess=false){
  return 'permissions.steer-lab={filesystem={":minimal"="read",'+JSON.stringify(cwd)+
    '="'+(readOnly?'read':'write')+'"},network={enabled='+leadAccess+'}}';
}

// 安装前用正式会话相同的工具环境、目录权限和用户验证。完全离线，不加载身份，不碰已有任务。
export function probeWindowsReview(runtime,parent){
  if(!windows)throw Error('只读审查探针仅适用于 Windows');
  const root=realpathSync.native(mkdtempSync(join(parent,'.review-check-')));
  try{
    const home=join(root,'home'),cwd=join(root,'work'),state=join(home,'state');
    mkdirSync(cwd);mkdirSync(state,{recursive:true});
    const env=sandboxEnvironment({bin:runtime.codex},home,state,process.env);
    const file=join(cwd,'sample.txt');
    writeFileSync(file,'read-check',{flag:'wx'});
    const ps=join(env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const script=[
      "$ErrorActionPreference='Stop'",
      // Windows MXC 可能把进程默认目录映射到其他盘，使用已核实的完整路径。
      "$sample='"+file.replaceAll("'","''")+"'",
      "if(!$env:SYSTEMROOT -or (Get-Content -LiteralPath $sample -Raw) -ne 'read-check'){exit 2}",
      "try {Set-Content -LiteralPath $sample -Value 'unexpected' -ErrorAction Stop; exit 3} catch {}",
      "Write-Output 'REVIEW_OK'"
    ].join('\r\n');
    const args=[...windowsSandboxArgs(runtime),'sandbox','--include-managed-config',
      ...[permission(cwd,true),...shellPolicy(cwd,env)].flatMap(c=>['-c',c]),
      '-P','steer-lab','-C',cwd,'--',ps,'-NoProfile','-NonInteractive','-EncodedCommand',
      Buffer.from(script,'utf16le').toString('base64')];
    const [bin,argv]=codexCommand(runtime,args);
    const result=spawnSync(bin,argv,{cwd:home,env,windowsHide:true,timeout:30000,encoding:'utf8'});
    if(result.status!==0||!result.stdout?.includes('REVIEW_OK')||readFileSync(file,'utf8')!=='read-check')
      throw Error('Windows 审查环境未通过只读检查，请核对系统目录与沙箱策略');
  }finally{rmSync(root,{recursive:true,force:true,maxRetries:3});}
}

function command(cwd,readOnly,sandbox,skipSkills,childEnv,leadAccess,drive){
  // 委派由 Worker 独立创建会话，子岗不能继承主岗的权限。
  const conf=['agents.max_depth=0','model_provider="steer-lab"',
    'model_providers.steer-lab={name="OpenAI",wire_api="responses",requires_openai_auth=true,supports_websockets=false}',
    'cli_auth_credentials_store="ephemeral"','history.persistence="none"','approval_policy="never"',
    'default_permissions="steer-lab"',permission(cwd,readOnly,leadAccess),
    'project_doc_max_bytes=0','web_search="disabled"','mcp_servers={}','allow_login_shell=false',
    ...shellPolicy(cwd,childEnv,leadAccess,drive)];
  const projects=[];
  for(let dir=cwd;;dir=dirname(dir)){
    projects.push(JSON.stringify(dir)+'={trust_level="untrusted"}');
    if(dir===dirname(dir)) break;
  }
  conf.push('projects={'+projects.join(',')+'}');
  return [...sandbox,'app-server','--stdio','--strict-config',...conf.flatMap(c=>['-c',c]),
    ...(skipSkills?['--enable','skip_host_skill_discovery']:[]),...disabled.flatMap(d=>['--disable',d])];
}

export function localServer(cwd,env,readOnly,leadAccess=false){
  if(typeof leadAccess!=='boolean'||leadAccess&&readOnly!==false)throw Error('主岗权限配置无效');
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
  const model=env.STEER_LAB_MODEL||undefined;
  if(model && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(model)) throw Error('模型名称无效');
  const drive=windows&&leadAccess&&runtime.windowsSandbox!=='elevated'?taskDrive(cwd,childEnv):null;
  let child;
  try{
    const args=command(cwd,readOnly,sandbox,skipSkills,childEnv,leadAccess,drive);
    child=spawn(bin,[...prefix,...args],{...options,detached:!windows,stdio:['pipe','pipe','ignore']});
    if(drive)child.once('close',drive.release);
  }catch(e){drive?.release();throw e;}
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
