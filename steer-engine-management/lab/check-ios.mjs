import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {lstat,mkdtemp,open,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import {basename,join,resolve} from 'node:path';

const skip=summary=>({status:'skip',summary});
const fix=summary=>({status:'fix',summary:summary.slice(0,1600)});
const cancelled=()=>skip('已取消 iOS 检查。');
const unavailable=()=>skip('缺少可用的 Apple 沙箱、Xcode 或 iOS 模拟器 SDK，未实测 Swift 类型。');

// 仅允许读取系统工具和本轮副本。xcrun 也在隔离内查 SDK，不使用登录环境、项目参数或签名配置。
const profile=`(version 1)
(allow default)
(deny network* file-read-data file-write* process-exec)
(allow file-read-data process-exec
  (subpath "/System") (subpath "/usr/bin") (subpath "/usr/lib") (subpath "/usr/libexec")
  (subpath "/bin") (subpath "/Library/Developer") (subpath "/Library/Apple/System")
  (regex #"^/Applications/Xcode[^/]*\\.app/"))
(allow file-read-data
  (literal "/") (literal "/private") (literal "/private/tmp") (literal "/Applications")
  (literal "/Library") (subpath "/usr/share") (literal "/Library/Preferences/com.apple.dt.Xcode.plist")
  (literal "/private/var/db/xcode_select_link") (literal "/private/etc/localtime") (literal "/dev/urandom"))
(allow file-read-data file-write* (subpath (param "ROOT")) (literal "/dev/null"))`;

function run(home,signal,tool,args,limit=512*1024){
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const cache=join(home,'ModuleCache');
    const child=spawn('/usr/bin/sandbox-exec',['-D','ROOT='+home,'-p',profile,'/usr/bin/'+tool,...args],{
      cwd:home,detached:true,stdio:['ignore','pipe','pipe'],
      env:{HOME:home,CFFIXED_USER_HOME:home,TMPDIR:home,PATH:'/usr/bin:/bin',
        CLANG_MODULE_CACHE_PATH:cache,SWIFT_MODULECACHE_PATH:cache}
    });
    let stdout='',stderr='',bytes=0;
    const terminate=()=>{
      // Swift 驱动还会派生前端进程。等待整组退出后再清理临时目录。
      if(child.pid)try{process.kill(-child.pid,'SIGKILL');}catch{ /* 已退出 */ }
    };
    signal.addEventListener('abort',terminate,{once:true});
    function collect(data){
      bytes+=Buffer.byteLength(data);
      if(bytes>limit){terminate();return '';}
      return data;
    }
    child.stdout.setEncoding('utf8').on('data',data=>{stdout+=collect(data);});
    child.stderr.setEncoding('utf8').on('data',data=>{stderr+=collect(data);});
    child.once('error',reject);
    child.once('close',code=>{
      signal.removeEventListener('abort',terminate);
      resolve({code,stdout,stderr});
    });
  });
}

// 复制前复核路径和文件身份，拒绝跳出仓库的引用。工具永远只接触临时目录中的普通文件。
async function stage(cwd,home,signal){
  if(!(await lstat(cwd)).isDirectory())throw Error();
  const root=await realpath(cwd),sources=[];
  let count=0,budget=32*1024*1024,projects=0;
  async function walk(dir,depth){
    if(depth>16||await realpath(dir)!==dir)throw Error();
    for(const item of await readdir(dir,{withFileTypes:true})){
      signal.throwIfAborted();
      const name=item.name;
      if(name.startsWith('.')||/^(?:build|Pods|DerivedData|node_modules|Carthage)$/i.test(name))continue;
      if(++count>10000||item.isSymbolicLink())throw Error();
      const file=join(dir,name);
      if(item.isDirectory()){
        if(!/test/i.test(name))await walk(file,depth+1);
        continue;
      }
      const project=name==='project.pbxproj'&&/\.xcodeproj$/i.test(dir);
      if(!project&&(!/\.swift$/i.test(name)||name==='Package.swift'||/\.xcodeproj$/i.test(dir)))continue;
      if(!item.isFile()||await realpath(file)!==file)throw Error();
      const before=await lstat(file);
      if(!before.isFile()||before.nlink!==1||before.size>Math.min(8*1024*1024,budget))throw Error();
      const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try{
        const s=await handle.stat();
        if(s.ino!==before.ino||s.dev!==before.dev||s.size!==before.size||s.nlink!==1)throw Error();
        if(project&&++projects>1)return;
        const target=project?'project.pbxproj':'Source'+sources.length+'.swift';
        const data=await handle.readFile();
        if(data.length!==s.size)throw Error();
        budget-=data.length;
        await writeFile(join(home,target),data,{flag:'wx',mode:0o400});
        if(!project)sources.push({target,name});
      }finally{await handle.close();}
    }
  }
  await walk(root,0);
  return {projects,sources};
}

const phases=new Set(['PBXSourcesBuildPhase','PBXResourcesBuildPhase','PBXFrameworksBuildPhase',
  'PBXHeadersBuildPhase','PBXCopyFilesBuildPhase']);
function inspectProject(json){
  let project;
  try{project=JSON.parse(json);}catch{return 'project.pbxproj 无法解析。';}
  const objects=project?.objects,root=objects?.[project?.rootObject];
  if(root?.isa!=='PBXProject'||!Array.isArray(root.targets))return 'project.pbxproj 缺少有效的 PBXProject 和目标列表。';
  for(const obj of Object.values(objects)){
    if(typeof obj?.isa!=='string')return 'project.pbxproj 含无效对象。';
    if((obj.isa.endsWith('BuildPhase')&&!phases.has(obj.isa))||['PBXBuildRule','PBXLegacyTarget'].includes(obj.isa)
        ||'shellScript' in obj||'shellPath' in obj||'script' in obj||'buildToolPath' in obj)
      return 'project.pbxproj 含自定义脚本、构建规则或不支持的构建阶段，请移除后重试。';
    if(obj.sourceTree==='<absolute>'||[obj.path,obj.relativePath,obj.dstPath].some(path=>typeof path==='string'&&
        /(^[~\/]|(?:^|[\\/])\.\.(?:[\\/]|$)|\.(?:sh|command|bash|zsh|py|rb|js|mjs|pl|scpt)$)/i.test(path)))
      return 'project.pbxproj 含越界文件、脚本引用或绝对路径。';
    for(const [key,value] of Object.entries(obj.buildSettings??{})){
      if(/^(?:CC|CXX|LD|LDPLUSPLUS|SWIFT_EXEC|SWIFT_DRIVER|CODE_SIGNING_TOOL|SHELL)(?:$|\[)/.test(key)
        ||/(?:^|\s)-(?:load-plugin|plugin-path|external-plugin-path|load\b)|(?:^|\/)\.\.\/|\.(?:sh|bash|zsh|command|py|rb|js|mjs)\b/i.test(String(value)))
        return 'project.pbxproj 含外部执行工具、脚本或越界构建设置。';
    }
  }
  if(!root.targets.some(id=>objects[id]?.isa==='PBXNativeTarget'&&objects[id].productType==='com.apple.product-type.application'))
    return 'project.pbxproj 没有应用目标。';
}

// 不回显 Swift 的原始报错、源码片段或 #error 文本，只保留本次源文件映射、行列和可操作的错误分类。
function diagnostics(output,sources){
  const kinds=[
    [/cannot find|not in scope/,'找不到声明或符号'],[/no such module|missing required module/,'缺少依赖模块'],
    [/cannot convert|cannot assign|type mismatch/,'类型不匹配'],[/does not conform/,'未满足协议要求'],
    [/has no member/,'找不到成员'],[/missing argument|extra argument|argument label/,'调用参数有误'],
    [/ambiguous|could not be inferred|cannot infer/,'类型推断失败'],[/invalid redeclaration/,'重复声明'],
    [/unable to type-check/,'表达式过于复杂'],[/expected |unexpected /,'语法不完整']
  ];
  const errors=new Set();
  for(const line of output.split('\n')){
    const m=/^(?:.*\/)?Source(\d+)\.swift:(\d{1,9}):(\d{1,9}): (?:fatal )?error: (.*)$/.exec(line);
    if(!m||!sources[m[1]])continue;
    const {name,target}=sources[m[1]];
    const label=/^[\p{L}\p{M}0-9 _.()-]{1,80}\.swift$/u.test(name)&&
      !/(?:token|secret|password|credential|sk-|gh[pousr]_|AKIA|[A-Za-z\d]{32})/i.test(name)?name:target;
    errors.add(label+':'+m[2]+':'+m[3]+' '+(kinds.find(([pattern])=>pattern.test(m[4]))?.[1]??'请核对该处代码'));
    if(errors.size===12)break;
  }
  return 'Swift 类型检查未通过。'+([...errors].join('。')||'请核对应用源码、依赖和模拟器 SDK。');
}

export async function checkIOS({cwd,signal}){
  if(signal?.aborted)return cancelled();
  if(process.platform!=='darwin')return unavailable();
  const timeout=AbortSignal.timeout(90000),stop=signal?AbortSignal.any([timeout,signal]):timeout;
  let home;
  try{
    home=await mkdtemp('/private/tmp/steer-ios-');
    const {projects,sources}=await stage(resolve(cwd),home,stop);
    if(projects!==1)return fix('需要且仅允许一个 .xcodeproj 目录下的 project.pbxproj。');
    if(!sources.length)return fix('未找到应用 Swift 源文件。');
    const parsed=await run(home,stop,'plutil',['-convert','json','-o','-','project.pbxproj'],16*1024*1024);
    stop.throwIfAborted();
    if(parsed.code!==0)return /^sandbox-exec:/m.test(parsed.stderr)?unavailable():fix('project.pbxproj 未通过 plutil 结构检查。');
    const issue=inspectProject(parsed.stdout);
    if(issue)return fix(issue);
    const sdk=await run(home,stop,'xcrun',['--sdk','iphonesimulator','--show-sdk-path']);
    stop.throwIfAborted();
    const path=sdk.stdout.trim();
    if(sdk.code!==0||!path.startsWith('/')||!/^iPhoneSimulator[\d.]*\.sdk$/i.test(basename(path)))return unavailable();
    // macOS 不允许二次 sandbox_apply。@State、#Preview 等 SDK 宏进程继承外层系统沙箱，
    // 不再自行嵌套沙箱。始终经 run 启动，不传入任何项目插件、编译标志或搜索路径。
    const result=await run(home,stop,'xcrun',['swiftc','-typecheck','-sdk',path,'-target','arm64-apple-ios17.0-simulator',
      '-swift-version','5','-parse-as-library','-module-cache-path',join(home,'ModuleCache'),'-module-name','LabCheck',
      '-Xfrontend','-disable-sandbox','-whole-module-optimization','-diagnostic-style','llvm',...sources.map(f=>f.target)]);
    stop.throwIfAborted();
    if(result.code!==0){
      if(/^(?:sandbox-exec:|xcrun: error: unable to find utility)/m.test(result.stderr))return unavailable();
      return fix(diagnostics(result.stderr,sources));
    }
    return {status:'pass',summary:'工程结构及 '+sources.length+' 个 Swift 源文件通过 iOS 17 模拟器类型检查。未构建、签名或运行应用。'};
  }catch(error){
    if(signal?.aborted)return cancelled();
    if(timeout.aborted)return fix('iOS 类型检查超时，请精简代码或拆分复杂表达式。');
    if(error.syscall?.startsWith('spawn'))return unavailable();
    return fix('无法安全读取 iOS 工程，请检查文件大小、数量、链接和目录结构。');
  }finally{
    if(home)await rm(home,{recursive:true,force:true,maxRetries:2});
  }
}
