import childProcess from 'node:child_process';
import os from 'node:os';
import {constants} from 'node:fs';
import {lstat,mkdir,mkdtemp,open,readdir,readFile,realpath,rename,rm,writeFile} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';

const result=(status,summary,app=null,ipa=null,bundleId=null)=>({status,summary,app,ipa,bundleId});
class Failure extends Error{}
function requireThat(condition,reason){if(!condition)throw new Failure(reason);}
const invalid='工程结构不受支持，需要一个独立 SwiftUI 应用目标和共享 scheme。';
const unsafe='工程含自定义脚本、外部依赖、越界路径或未允许的构建设置。';
const badFiles='源码或产物不是独立的普通文件，或超过大小、数量限制。';
const signature='真机签名、应用标识、团队、有效期或设备授权校验失败，未生成安装包。';
const plain=value=>typeof value==='string'&&/^[\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,119}$/u.test(value);
const bundle=value=>typeof value==='string'&&/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(value)&&value.length<=255;

function command(cwd,signal,device){
  const env={PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8',TMPDIR:cwd+'/',
    HOME:device?os.homedir():cwd};
  if(!device)env.CFFIXED_USER_HOME=cwd;
  return async(tool,args,message)=>{
    signal.throwIfAborted();
    const response=await new Promise((resolve,reject)=>{
      const child=childProcess.spawn('/usr/bin/'+tool,args,{cwd,env,detached:true,stdio:['ignore','pipe','pipe']});
      let stdout='',stderr='',size=0;
      const stop=()=>{if(child.pid)try{process.kill(-child.pid,'SIGKILL');}catch{ /* 已结束 */ }};
      signal.addEventListener('abort',stop,{once:true});
      const collect=data=>{
        size+=Buffer.byteLength(data);
        if(size>16*1024*1024){stop();return '';}
        return data;
      };
      child.stdout.setEncoding('utf8').on('data',data=>{stdout+=collect(data);});
      child.stderr.setEncoding('utf8').on('data',data=>{stderr+=collect(data);});
      child.once('error',reject);
      child.once('close',code=>{
        signal.removeEventListener('abort',stop);
        resolve({code,stdout,stderr,overflow:size>16*1024*1024});
      });
    });
    signal.throwIfAborted();
    if(response.code!==0||response.overflow){
      if(/xcode-select: error:|requires Xcode, but active developer directory|license agreements|SDK .* cannot be located/.test(response.stderr))
        throw new Failure('本机未配置完整的 Xcode 或所需 SDK。');
      // 不回显源码、目录、设备信息或签名工具输出。对常见工程错误给出可执行的修正方向。
      if(tool==='xcodebuild'){
        const log=response.stderr+'\n'+response.stdout;
        const diagnostics=log.split('\n').filter(s=>/error:|fatal error:|: error /i.test(s)).join('\n');
        if(/module built without '-enable-testing'|not compiled for testing/i.test(log))
          throw new Failure(message+' 请在被测应用的 Debug 配置开启 ENABLE_TESTABILITY。');
        const missing=/([\p{L}\p{N}_ -]{1,60}\.swift:\d{1,8}:\d{1,8}): error: missing argument for parameter '([A-Za-z_][A-Za-z_0-9]{0,40})'/u.exec(diagnostics);
        if(missing&&!/token|secret|password|credential|gh[pousr]_|sk-|[a-z0-9]{30}/i.test(missing[1]+missing[2]))
          throw new Failure(message+' '+missing[1]+' 缺少参数 '+missing[2]+'。请同步检查相关调用。');
        const swift=/([\p{L}\p{N}_ -]{1,60}\.swift:\d{1,8}:\d{1,8}): error: cannot find '([A-Za-z_][A-Za-z_0-9]{0,40})' in scope/u.exec(diagnostics);
        if(swift&&!/token|secret|password|gh[pousr]_|sk-|[a-z0-9]{30}/i.test(swift[1]+swift[2]))
          throw new Failure(message+' '+swift[1]+' 缺少 '+swift[2]+'。请核对应用目标的 PBXSourcesBuildPhase 是否包含所有相关源码，特别是后加的文件。');
        const problems=[
          [/Unable to find a destination matching|supported platforms|ineligible destinations/i,'无法选择 iOS 目标，请在工程 Debug 和 Release 核对 SDKROOT = iphoneos、SUPPORTED_PLATFORMS 以及 PRODUCT_NAME。'],
          [/app icon|AppIcon|asset catalog|actool.*failed/i,'检查 AppIcon 资源是否为支持的 1024 像素 PNG，且目录、清单和资源构建阶段一致。'],
          [/No profiles for|requires a development team|provisioning profile/i,'未取得该应用的开发描述文件。'],
          [/No Accounts|Failed to register bundle identifier|authentication failed|session has expired/i,'请检查开发者账号和应用标识。'],
          [/duplicate|multiple commands produce/i,'构建时生成重复文件，请核对资源、源码及 Info.plist 的目标成员。'],
          [/does not contain a scheme|not currently configured for the build action/i,'共享 Scheme 未包含应用的有效构建入口。'],
          [/could not be opened|could not be read|failed to load project|malformed project/i,'工程无法读取，请核对文件、配置标识与工程对象引用。'],
          [/build input file cannot be found|no such file or directory/i,'缺少构建输入文件，请核对 app 目标下源码、资源和 Info.plist 的引用路径。'],
          [/undefined symbols|linker command failed/i,'链接失败，请核对应用入口和构建目标需要的源文件。']
        ];
        const why=problems.find(([pattern])=>pattern.test(diagnostics));
        if(why)throw new Failure(message+why[1]);
      }
      const match=tool==='xcodebuild'&&/(?:^|\/)([\p{L}\p{N}_ -]{1,60}\.swift:\d{1,8}:\d{1,8}): error:/mu.exec(response.stderr+'\n'+response.stdout);
      throw new Failure(message+(match&&!/token|secret|password|credential|gh[pousr]_|sk-|[a-z0-9]{30}/i.test(match[1])?' 请检查 '+match[1]+'。':''));
    }
    return response.stdout;
  };
}

async function regular(file){
  const s=await lstat(file);
  requireThat(s.isFile()&&s.nlink===1&&await realpath(file)===file,badFiles);
  return s;
}

// 即使来源已经是 Worker 的临时副本，也不直接把它交给 Xcode。仅复制应用源码和静态资源。
async function snapshot(root,dest,signal){
  const projects=[],schemes=[];
  let count=0,budget=64*1024*1024,swift=0;
  async function walk(dir,depth){
    requireThat(depth<=16&&await realpath(dir)===dir,badFiles);
    for(const entry of await readdir(dir,{withFileTypes:true})){
      signal.throwIfAborted();
      const file=join(dir,entry.name),path=relative(root,file),target=join(dest,path);
      requireThat(++count<=2000&&!entry.isSymbolicLink(),badFiles);
      if(['.gitignore','.gitattributes','.DS_Store'].includes(entry.name))continue;
      requireThat(/^[\p{L}\p{N}_@ .+()-]+$/u.test(entry.name)&&!entry.name.startsWith('.'),unsafe);
      if(entry.isDirectory()){
        requireThat(!/\.(?:framework|xcframework|bundle|plugin|app|xctoolchain|swiftpm)$|^(?:Pods|Carthage|node_modules|DerivedData)$/i.test(entry.name),unsafe);
        await walk(file,depth+1);
        continue;
      }
      const s=await regular(file);
      requireThat(s.size<=Math.min(budget,16*1024*1024),badFiles);
      if(entry.name==='project.pbxproj'&&dirname(file).endsWith('.xcodeproj'))projects.push(target);
      else if(entry.name.endsWith('.xcscheme'))schemes.push(target);
      else if(/\.xcodeproj[\\/]project\.xcworkspace[\\/]contents\.xcworkspacedata$/.test(path))continue;
      else{
        requireThat(!/\.xcodeproj[\\/]/.test(path)&&!/^Package(?:@.*)?\.swift$/i.test(entry.name)&&
          /\.(?:swift|plist|xcprivacy|json|xcstrings|strings|stringsdict|txt|md|png|jpg|jpeg|heic|webp|pdf|svg|storyboard|xib)$/i.test(path),unsafe);
        if(path.endsWith('.swift'))swift++;
      }
      const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try{
        const stat=await handle.stat();
        requireThat(stat.dev===s.dev&&stat.ino===s.ino&&stat.nlink===1&&stat.size===s.size,badFiles);
        const data=Buffer.alloc(s.size+1);
        requireThat((await handle.read(data)).bytesRead===s.size,badFiles);
        budget-=s.size;
        await mkdir(dirname(target),{recursive:true,mode:0o700});
        await writeFile(target,data.subarray(0,s.size),{flag:'wx',mode:0o600});
      }finally{await handle.close();}
    }
  }
  await walk(root,0);
  requireThat(swift&&projects.length===1&&schemes.length===1&&
    dirname(schemes[0])===join(dirname(projects[0]),'xcshareddata','xcschemes'),invalid);
  return {pbx:projects[0],scheme:schemes[0]};
}

const types=new Set(['PBXProject','PBXNativeTarget','PBXGroup','PBXVariantGroup','PBXFileReference',
  'PBXTargetDependency','PBXContainerItemProxy','PBXBuildFile','PBXSourcesBuildPhase','PBXResourcesBuildPhase','PBXFrameworksBuildPhase',
  'PBXFileSystemSynchronizedRootGroup','PBXFileSystemSynchronizedBuildFileExceptionSet',
  'XCBuildConfiguration','XCConfigurationList']);
const flags=new Set(`ALWAYS_SEARCH_USER_PATHS ASSETCATALOG_COMPILER_APPICON_NAME ASSETCATALOG_COMPILER_GLOBAL_ACCENT_COLOR_NAME
ASSETCATALOG_COMPILER_GENERATE_SWIFT_ASSET_SYMBOL_EXTENSIONS ASSETCATALOG_COMPILER_GENERATE_ASSET_SYMBOLS
CLANG_CXX_LANGUAGE_STANDARD CLANG_CXX_LIBRARY CLANG_ENABLE_MODULES CLANG_ENABLE_OBJC_ARC CLANG_ENABLE_OBJC_WEAK
CLANG_ENABLE_EXPLICIT_MODULES CLANG_ENABLE_MODULE_DEBUGGING CLANG_ENABLE_CODE_COVERAGE
CODE_SIGN_IDENTITY CODE_SIGN_STYLE COPY_PHASE_STRIP CURRENT_PROJECT_VERSION DEBUG_INFORMATION_FORMAT
DEVELOPMENT_TEAM ENABLE_TESTABILITY ENABLE_USER_SCRIPT_SANDBOXING ENABLE_PREVIEWS ENABLE_STRICT_OBJC_MSGSEND
ENABLE_NS_ASSERTIONS ENABLE_BITCODE ENABLE_DEBUG_DYLIB GCC_C_LANGUAGE_STANDARD GCC_NO_COMMON_BLOCKS GCC_TREAT_WARNINGS_AS_ERRORS
GCC_DYNAMIC_NO_PIC GCC_OPTIMIZATION_LEVEL GCC_PREPROCESSOR_DEFINITIONS GENERATE_INFOPLIST_FILE INFOPLIST_FILE
IPHONEOS_DEPLOYMENT_TARGET LD_RUNPATH_SEARCH_PATHS LOCALIZATION_PREFERS_STRING_CATALOGS MARKETING_VERSION
MTL_ENABLE_DEBUG_INFO MTL_FAST_MATH ONLY_ACTIVE_ARCH PRODUCT_BUNDLE_IDENTIFIER PRODUCT_NAME SDKROOT
STRING_CATALOG_GENERATE_SYMBOLS SUPPORTS_MACCATALYST SUPPORTS_MAC_DESIGNED_FOR_IPHONE_IPAD
SUPPORTS_XR_DESIGNED_FOR_IPHONE_IPAD SUPPORTED_PLATFORMS SWIFT_ACTIVE_COMPILATION_CONDITIONS SWIFT_APPROACHABLE_CONCURRENCY
SWIFT_COMPILATION_MODE SWIFT_DEFAULT_ACTOR_ISOLATION SWIFT_EMIT_LOC_STRINGS SWIFT_OPTIMIZATION_LEVEL
SWIFT_STRICT_CONCURRENCY SWIFT_TREAT_WARNINGS_AS_ERRORS SWIFT_VERSION TARGETED_DEVICE_FAMILY VALIDATE_PRODUCT VERSIONING_SYSTEM`.split(/\s+/));

function checkSettings(settings){
  for(const [key,value] of Object.entries(settings)){
    requireThat(flags.has(key)||/^(?:(?:CLANG_(?:WARN|ANALYZER)|GCC_WARN|SWIFT_UPCOMING_FEATURE|INFOPLIST_KEY)_[A-Za-z0-9_]+)$/.test(key),unsafe);
    for(const item of Array.isArray(value)?value:[value]){
      requireThat(['number','string'].includes(typeof item)&&String(item).length<=2048,unsafe);
      if(key==='LD_RUNPATH_SEARCH_PATHS'){
        requireThat(String(item).trim().split(/\s+/).every(p=>['$(inherited)','@executable_path/Frameworks','@loader_path/Frameworks'].includes(p)),unsafe);
        continue;
      }
      const literal=String(item).replace(/\$\((?:inherited|TARGET_NAME|PRODUCT_NAME|PRODUCT_BUNDLE_IDENTIFIER|MARKETING_VERSION|CURRENT_PROJECT_VERSION)\)/g,'');
      requireThat(!/[\x00-\x1f`$\\;|&<>~]|\.\.|^\/|(?:^|\s)@/.test(literal),unsafe);
      if(key==='INFOPLIST_FILE')requireThat(/^[\p{L}\p{N}_ ./-]+\.plist$/u.test(item)&&!item.startsWith('/'),unsafe);
      else if(!key.startsWith('INFOPLIST_KEY_'))requireThat(!literal.includes('/'),unsafe);
      if(key==='SWIFT_OPTIMIZATION_LEVEL')requireThat(['-Onone','-O','-Osize','-Ounchecked'].includes(item),unsafe);
      else if(key==='PRODUCT_BUNDLE_IDENTIFIER')requireThat(bundle(item),unsafe);
      else requireThat(!/(?:^|\s)-[A-Za-z]/.test(literal),unsafe);
    }
  }
}

function audit(project){
  const objects=project?.objects,root=objects?.[project?.rootObject];
  requireThat(root?.isa==='PBXProject'&&Array.isArray(root.targets),invalid);
  const apps=root.targets.filter(ref=>objects[ref]?.productType==='com.apple.product-type.application');
  const tests=root.targets.filter(ref=>objects[ref]?.productType==='com.apple.product-type.bundle.unit-test');
  requireThat(apps.length===1&&tests.length+1===root.targets.length&&tests.length<=8,invalid);
  const id=apps[0],target=objects[id];
  const testConfigs=new Set(tests.flatMap(key=>objects[objects[key].buildConfigurationList]?.buildConfigurations??[]));
  // 单元测试与应用分开。构建副本只选中应用，既不启动测试宿主，也不替测试签名。
  root.targets=[id];
  requireThat(/^[A-Za-z0-9_]{1,64}$/.test(id)&&target?.isa==='PBXNativeTarget'&&plain(target.name)&&
    target.productType==='com.apple.product-type.application'&&Array.isArray(target.buildPhases)&&
    target.buildPhases.some(p=>objects[p]?.isa==='PBXSourcesBuildPhase'),invalid);
  for(const [ref,obj] of Object.entries(objects)){
    requireThat(types.has(obj?.isa)&&!(obj.isa==='PBXNativeTarget'&&ref!==id&&!tests.includes(ref)),unsafe);
    if(obj.isa==='PBXTargetDependency')requireThat(obj.target===id&&(!obj.targetProxy||objects[obj.targetProxy]?.isa==='PBXContainerItemProxy'),unsafe);
    if(obj.isa==='PBXContainerItemProxy')
      requireThat(obj.containerPortal===project.rootObject&&String(obj.proxyType)==='1'&&obj.remoteGlobalIDString===id,unsafe);
    if(tests.includes(ref)&&obj.dependencies){
      requireThat(Array.isArray(obj.dependencies)&&obj.dependencies.every(k=>objects[k]?.isa==='PBXTargetDependency'),unsafe);
      obj.dependencies=[];
    }
    for(const key of ['dependencies','buildRules','packageReferences','packageProductDependencies','projectReferences'])
      if(key in obj)requireThat(Array.isArray(obj[key])&&!obj[key].length,unsafe);
    requireThat(!Object.keys(obj).some(k=>/script|shell|baseConfiguration|buildTool|compilerFlags|repositoryURL|productRef$/i.test(k)),unsafe);
    if(obj.settings)requireThat(Object.keys(obj.settings).every(k=>['ATTRIBUTES','ASSET_TAGS'].includes(k)),unsafe);
    if(obj.sourceTree)requireThat(['<group>','SOURCE_ROOT','SDKROOT','BUILT_PRODUCTS_DIR'].includes(obj.sourceTree),unsafe);
    for(const key of ['path','name','productName','projectDirPath','projectRoot']){
      const path=obj[key];
      if(!path)continue;
      requireThat(typeof path==='string'&&!/(?:^[-~\/]|\.\.|[\x00-\x1f$\\`:@]|\.(?:sh|bash|zsh|py|rb|js|mjs|command|dylib|a|xcconfig|xcodeproj|swiftpackage)$)/i.test(path),unsafe);
      if(key==='path'&&obj.sourceTree==='SDKROOT')
        requireThat(/^System\/Library\/Frameworks\/[A-Za-z0-9]+\.framework$/.test(path),unsafe);
    }
    if(testConfigs.has(ref)&&obj.buildSettings){
      const settings=obj.buildSettings;
      if(settings.BUNDLE_LOADER!==undefined)requireThat(settings.BUNDLE_LOADER==='$(TEST_HOST)',unsafe);
      if(settings.TEST_HOST!==undefined)requireThat(settings.TEST_HOST==='$(BUILT_PRODUCTS_DIR)/'+target.name+'.app/'+target.name,unsafe);
      delete settings.TEST_HOST;
      delete settings.BUNDLE_LOADER;
    }
    if(obj.buildSettings)checkSettings(obj.buildSettings);
  }
  return {id,target:target.name,tests};
}

// 依据审核后的值生成等价 OpenStep，避免解析器对原始转义、重复键或注释的理解不同。
function serialize(value){
  if(Array.isArray(value))return '('+value.map(serialize).join(', ')+')';
  if(value&&typeof value==='object')return '{ '+Object.entries(value).map(([k,v])=>JSON.stringify(k)+' = '+serialize(v)+';').join('\n')+' }';
  requireThat(['number','string','boolean'].includes(typeof value),invalid);
  return JSON.stringify(String(value));
}

async function prepare(files,run,archive=false){
  const source=await run('plutil',['-convert','json','-o','-',files.pbx],invalid);
  const original=JSON.parse(source),project=structuredClone(original),{id,target,tests}=audit(project);
  const path=dirname(files.pbx),name=basename(files.scheme,'.xcscheme'),container=basename(path);
  const xml=await readFile(files.scheme,'utf8');
  requireThat(plain(name)&&plain(container)&&!/<[!]|PreActions|PostActions|ExecutionAction|ScriptText|shellToInvoke|PathRunnable|customLLDBInitFile|EnvironmentVariable|CommandLineArgument|AdditionalOption/i.test(xml),unsafe);
  const entries=xml.match(/<BuildActionEntry\b[^>]*>[\s\S]*?<\/BuildActionEntry>/g);
  const references=[...xml.matchAll(/<BuildableReference\b([^>]*)>/g)];
  requireThat(entries?.length===1&&/<BuildableReference\b/.test(entries[0])&&references.length>0,invalid);
  for(const [,attributes] of references){
    const attr=key=>attributes.match(new RegExp('\\b'+key+'\\s*=\\s*["\']([^"\']*)["\']'))?.[1];
    const key=attr('BlueprintIdentifier');
    requireThat((key===id||tests.includes(key))&&attr('ReferencedContainer')==='container:'+container,invalid);
  }
  requireThat(new RegExp('BlueprintIdentifier\\s*=\\s*["\']'+id+'["\']').test(entries[0]),invalid);
  // 只保留目标的 BuildAction，不执行原 scheme 的启动、测试或外部动作。
  await writeFile(files.pbx,'// !$*UTF8*$!\n'+serialize(project),'utf8');
  await writeFile(files.scheme,`<?xml version="1.0" encoding="UTF-8"?>
<Scheme version="1.7"><BuildAction parallelizeBuildables="NO" buildImplicitDependencies="NO">
<BuildActionEntries><BuildActionEntry buildForTesting="NO" buildForRunning="YES" buildForProfiling="NO" buildForArchiving="${archive?'YES':'NO'}" buildForAnalyzing="NO">
<BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="${id}" BuildableName="${target}.app" BlueprintName="${target}" ReferencedContainer="container:${container}"/>
</BuildActionEntry></BuildActionEntries></BuildAction>${archive?'<ArchiveAction buildConfiguration="Release" revealArchiveInOrganizer="NO"/>':''}</Scheme>`);
  // 只编译随工程提供的测试。保留已审计的测试宿主设置，禁止原 Scheme 中的可执行动作。
  async function compileTests(args,work){
    if(!tests.length)return;
    const refs=tests.map(key=>{
      const title=original.objects[key].name;
      requireThat(/^[A-Za-z0-9_]{1,64}$/.test(key)&&plain(title),invalid);
      return `<TestableReference skipped="NO"><BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="${key}" BuildableName="${title}.xctest" BlueprintName="${title}" ReferencedContainer="container:${container}"/></TestableReference>`;
    });
    const config=await readFile(files.scheme,'utf8');
    await writeFile(files.pbx,'// !$*UTF8*$!\n'+serialize(original),'utf8');
    await writeFile(files.scheme,config.replace('buildForTesting="NO"','buildForTesting="YES"')
      .replace('</Scheme>','<TestAction buildConfiguration="Debug"><Testables>'+refs.join('')+'</Testables></TestAction></Scheme>'));
    const flags=args.filter(a=>!a.startsWith('CONFIGURATION_BUILD_DIR='));
    flags[flags.indexOf('-derivedDataPath')+1]=join(work,'TestDerived');
    await run('xcodebuild',[...flags,'build-for-testing'],'随附的模拟器测试编译失败。');
    const products=join(work,'TestDerived','Build','Products');
    const targets=(await readdir(products,{recursive:true})).filter(p=>p.endsWith('.xctest'));
    requireThat(targets.length>=tests.length,'未生成全部单元测试目标，请检查工程中的测试配置。');
  }
  return {path,name,compileTests,hasTests:tests.length>0};
}

async function productInfo(products,run,device){
  const names=(await readdir(products)).filter(f=>f.endsWith('.app'));
  requireThat(names.length===1&&plain(names[0]),'没有找到唯一的应用产物。');
  const app=join(products,names[0]);
  async function inspect(dir){
    requireThat((await lstat(dir)).isDirectory()&&await realpath(dir)===dir,badFiles);
    for(const entry of await readdir(dir,{withFileTypes:true})){
      const path=join(dir,entry.name);
      if(entry.isDirectory())await inspect(path);
      else await regular(path);
    }
  }
  await inspect(app);
  const message='应用信息、平台或可执行文件不完整。';
  const info=JSON.parse(await run('plutil',['-convert','json','-o','-',join(app,'Info.plist')],message));
  requireThat(info.CFBundlePackageType==='APPL'&&bundle(info.CFBundleIdentifier),'请核对应用 Info.plist 的 CFBundlePackageType 与 CFBundleIdentifier。');
  requireThat(plain(info.CFBundleExecutable),'请核对应用 Info.plist 中 CFBundleExecutable 及目标的 PRODUCT_NAME。');
  requireThat(info.CFBundleSupportedPlatforms?.includes(device?'iPhoneOS':'iPhoneSimulator'),
    'CFBundleSupportedPlatforms 与实际目标不匹配，应由 Xcode 根据 SDK 生成，请勿把平台固定为单一值。');
  const exe=await regular(join(app,info.CFBundleExecutable));
  requireThat(exe.size>0&&(exe.mode&0o111),message);
  return {app,info,bundleId:info.CFBundleIdentifier};
}

// 用 Apple 工具核验产品签名及内嵌描述文件。只在本轮隔离目录中解析，不返回证书和设备列表。
async function verifyDevice(work,run,app,bundleId,team,udid){
  const profile=join(work,'profile.plist'),entitlements=join(work,'signed.plist');
  const extract=async(key,format='json')=>run('plutil',['-extract',key,format,'-o','-',profile],signature);
  const list=async key=>{
    const value=JSON.parse(await extract(key));
    requireThat(Array.isArray(value),signature);
    return value;
  };
  await run('codesign',['--verify','--strict','--deep',app],signature);
  await run('codesign',['--verify','-R=anchor apple generic and certificate leaf[subject.OU] = "'+team+'" and identifier "'+bundleId+'"',app],signature);
  const xml=await run('codesign',['--display','--entitlements','-','--xml','--extract-certificates',app],signature);
  await writeFile(entitlements,xml,{flag:'wx',mode:0o600});
  const signed=JSON.parse(await run('plutil',['-convert','json','-o','-',entitlements],signature));
  await run('security',['cms','-D','-i',join(app,'embedded.mobileprovision'),'-o',profile],signature);
  // 同一团队可以有多张证书，须核实实际签名证书也在该描述文件的授权列表中。
  const cert=await readFile(join(work,'codesign0'));
  const allowed=await extract('DeveloperCertificates','xml1');
  requireThat(cert.length&&[...allowed.matchAll(/<data>([A-Za-z0-9+\s/=]+)<\/data>/g)]
    .some(m=>Buffer.from(m[1],'base64').equals(cert)),signature);
  const auth=JSON.parse(await extract('Entitlements'));
  requireThat((await list('TeamIdentifier')).includes(team)&&
    (await list('ProvisionedDevices')).some(d=>typeof d==='string'&&d.toUpperCase()===udid.toUpperCase())&&
    (await list('Platform')).includes('iOS')&&Date.parse((await extract('ExpirationDate','raw')).trim())>Date.now(),signature);
  const teamKey='com.apple.developer.team-identifier';
  requireThat(auth[teamKey]===team&&signed[teamKey]===team&&
    (await list('ApplicationIdentifierPrefix')).some(prefix=>signed['application-identifier']===prefix+'.'+bundleId),signature);
  function permitted(claim,rule){
    if(Array.isArray(claim))return Array.isArray(rule)&&claim.every(c=>rule.some(r=>permitted(c,r)));
    if(typeof rule==='string'&&rule.endsWith('*'))return typeof claim==='string'&&claim.startsWith(rule.slice(0,-1));
    return claim===rule;
  }
  requireThat(Object.entries(signed).every(([key,value])=>permitted(value,auth[key])),signature);
}

// Xcode 会把 SVG 文件名保留在图标切片里。仅在一次性构建副本编译普通 AppIcon SVG。
export async function compileDistributionIcons(root,signal){
  const converted=[];
  for(const item of await readdir(root,{recursive:true,withFileTypes:true})){
    if(!item.isDirectory()||!item.name.endsWith('.appiconset'))continue;
    const folder=join(item.parentPath,item.name);
    requireThat(await realpath(folder)===folder,unsafe);
    const index=join(folder,'Contents.json');
    await regular(index);
    const catalog=JSON.parse(await readFile(index,'utf8'));
    let changed=false;
    for(const image of catalog.images??[]){
      const name=image.filename;
      if(!/\.svg$/i.test(name??''))continue;
      requireThat(plain(name)&&converted.length<32,unsafe);
      const filename=join(folder,name);
      requireThat((await regular(filename)).size<=1024*1024,badFiles);
      const size=/^(\d+(?:\.\d+)?)x\1$/.exec(image.size);
      const scale=/^([123])x$/.exec(image.scale??'1x');
      const pixels=Number(size?.[1])*Number(scale?.[1]);
      requireThat(Number.isInteger(pixels)&&pixels>0&&pixels<=2048,'请提供尺寸明确的方形 App 图标。');
      const src=await readFile(filename);
      requireThat(!/<!DOCTYPE|<!ENTITY|<script\b|<foreignObject\b|\bhref\s*=|@import/i.test(src.toString()),unsafe);
      signal?.throwIfAborted();
      let png;
      for(const bin of ['/opt/homebrew/bin/rsvg-convert','/usr/local/bin/rsvg-convert']){
        try{
          // 从标准输入渲染，无源文件路径，禁止解析相对路径的外部资源。
          png=childProcess.execFileSync(bin,['-w',String(pixels),'-h',String(pixels)],{
            input:src,cwd:folder,timeout:15000,maxBuffer:20*1024*1024,
            stdio:['pipe','pipe','pipe'],env:{PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'}});
          break;
        }catch(e){if(e.code!=='ENOENT')break;}
      }
      requireThat(png?.length>32&&png.subarray(0,8).toString('hex')==='89504e470d0a1a0a'&&
        png.readUInt32BE(16)===pixels&&png.readUInt32BE(20)===pixels,'无法编译 App 图标，需安装 librsvg 或使用 PNG 图标。');
      requireThat(png[25]===2,'App 图标需提供不含透明通道的 RGB 图片。');
      image.filename='DistributionIcon-'+converted.length+'.png';
      await writeFile(join(folder,image.filename),png,{mode:0o600,flag:'wx'});
      converted.push({name,pixels,out:image.filename});
      changed=true;
    }
    if(changed)await writeFile(index,JSON.stringify(catalog));
  }
  return converted;
}

export function distributionIssues(info,assets){
  const issues=[];
  if(info.UIDeviceFamily?.includes(2)&&info.UIRequiresFullScreen!==true){
    const list=info['UISupportedInterfaceOrientations~ipad']??info.UISupportedInterfaceOrientations;
    if(!Array.isArray(list)||!['Portrait','PortraitUpsideDown','LandscapeLeft','LandscapeRight'].every(x=>list.includes('UIInterfaceOrientation'+x)))
      issues.push('iPad 多任务支持需要声明完整的四个屏幕方向。');
  }
  if(!Array.isArray(assets))issues.push('无法解析图标资源。');
  else if(assets.some(a=>a.AssetType==='Icon Image'&&a.PixelWidth>=1024&&a.Opaque===false))
    issues.push('大尺寸 App 图标不能包含透明通道。');
  if(Array.isArray(assets)&&assets.some(a=>a.AssetType==='Icon Image'&&/\.svg$/i.test(a.RenditionName??'')))
    issues.push('归档仍含 SVG 图标切片，请将应用图标编译为 PNG 后重试。');
  return issues;
}

export async function buildIOS({cwd,out,signal,team,udid,allowProvisioning=false,distribution=false}){
  if(signal?.aborted)return result('skip','已取消 iOS 构建。');
  const device=team!=null||udid!=null;
  if(device&&!(typeof team==='string'&&/^[A-Z0-9]{10}$/.test(team)&&typeof udid==='string'&&/^(?:[A-F0-9]{40}|[A-F0-9]{8}-[A-F0-9]{16})$/i.test(udid)))
    return result('fix','真机构建需要同时提供有效的团队 ID 和设备 UDID。');
  if(typeof allowProvisioning!=='boolean'||(allowProvisioning&&!device))
    return result('fix','仅真机构建可以显式允许更新开发描述文件。');
  if(os.platform()!=='darwin')return result('skip','本机没有 Apple 构建工具。');
  const deadline=AbortSignal.timeout(300000),stop=signal?AbortSignal.any([deadline,signal]):deadline;
  let output,work,completed=false;
  try{
    requireThat(isAbsolute(cwd)&&isAbsolute(out)&&(await lstat(cwd)).isDirectory(),'需要独立的源码和产物目录。');
    const root=await realpath(cwd);
    requireThat(!resolve(out).startsWith(resolve(cwd)+sep)&&resolve(cwd)!==resolve(out),'产物目录不得放在源码内。');
    await mkdir(out,{recursive:true,mode:0o700});
    const destination=await realpath(out);
    requireThat((await lstat(out)).isDirectory()&&destination!==root&&!destination.startsWith(root+sep),'产物目录不得放在源码内。');
    output=await mkdtemp(join(destination,'ios-'));
    work=await mkdtemp(join(output,'.build-'));
    const src=join(work,'Source'),products=join(work,'Products');
    const run=command(work,stop,device);
    const project=await prepare(await snapshot(root,src,stop),run);
    if(distribution)await compileDistributionIcons(src,stop);
    const args=['-quiet','-project',project.path,'-scheme',project.name,'-configuration','Debug',
      '-sdk',device?'iphoneos':'iphonesimulator','-destination',device?'generic/platform=iOS':'generic/platform=iOS Simulator',
      '-derivedDataPath',join(work,'Derived'),'-disableAutomaticPackageResolution','-skipPackageUpdates',
      'CONFIGURATION_BUILD_DIR='+products,'ENABLE_USER_SCRIPT_SANDBOXING=YES','COMPILER_INDEX_STORE_ENABLE=NO'];
    if(device){
      args.push('CODE_SIGN_STYLE=Automatic','CODE_SIGNING_ALLOWED=YES','CODE_SIGNING_REQUIRED=YES',
        'CODE_SIGN_IDENTITY=Apple Development','DEVELOPMENT_TEAM='+team);
      if(allowProvisioning===true)args.push('-allowProvisioningUpdates');
    }else args.push('CODE_SIGNING_ALLOWED=NO','CODE_SIGNING_REQUIRED=NO');
    await run('xcodebuild',[...args,'build'],device?'真机 Debug 构建失败，请核对工程、开发证书和描述文件。':'模拟器 Debug 构建失败。');
    const built=await productInfo(products,run,device);
    if(distribution){
      const assets=JSON.parse(await run('xcrun',['assetutil','--info',join(built.app,'Assets.car')],'无法读取 App 图标资源。'));
      const issues=distributionIssues(built.info,assets);
      requireThat(!issues.length,issues.join(' '));
    }
    if(!device)await project.compileTests(args,work);
    if(device)await verifyDevice(work,run,built.app,built.bundleId,team,udid);
    const folder=device?join(output,'Payload'):output;
    if(device)await mkdir(folder,{mode:0o700});
    const app=join(folder,basename(built.app));
    await rename(built.app,app);
    let ipa=null;
    if(device){
      ipa=join(output,basename(app,'.app')+'.ipa');
      const message='安装包封装或完整性检查失败。';
      await run('ditto',['-c','-k','--norsrc','--keepParent',folder,ipa],message);
      requireThat((await regular(ipa)).size>0,message);
      await run('unzip',['-tqq',ipa],message);
      // 以实际交付的压缩包为准，核对原始产物及解包后的签名。
      const expanded=join(work,'Unpacked');
      await run('unzip',['-qq',ipa,'-d',expanded],message);
      const copy=join(expanded,'Payload',basename(app));
      await run('diff',['-rq',folder,join(expanded,'Payload')],message);
      await run('codesign',['--verify','--strict','--deep',copy],message);
    }
    await rm(work,{recursive:true,force:true,maxRetries:2});
    stop.throwIfAborted();
    completed=true;
    return result('pass',device?'真机 Debug 构建、签名和目标设备授权检查通过，已生成 IPA，未安装。':
      (project.hasTests?'模拟器 Debug 与测试目标均已编译，未执行单元测试。':'模拟器 Debug 构建成功，未签名或启动。'),app,ipa,built.bundleId);
  }catch(error){
    if(signal?.aborted)return result('skip','已取消 iOS 构建。');
    if(deadline.aborted)return result('fix','iOS 构建超过五分钟，已停止。');
    if(error.syscall?.startsWith('spawn')||error.message==='本机未配置完整的 Xcode 或所需 SDK。')
      return result('skip','本机缺少可用的 Xcode、SDK 或 Apple 工具。');
    return result('fix',error instanceof Failure?error.message:'iOS 工程或产物无法安全读取，请核对目录和工程结构。');
  }finally{
    if(output&&!completed)await rm(output,{recursive:true,force:true,maxRetries:2});
  }
}


// 仅供受信 Mac 交付工具复用。归档前同样过滤工程、脚本、依赖和 Scheme。
export async function prepareRelease(cwd,work,signal,signed=false){
  const run=command(work,signal,signed),src=join(work,'Source');
  const project=await prepare(await snapshot(await realpath(cwd),src,signal),run,true);
  const converted=await compileDistributionIcons(src,signal);
  return {run,project,converted,inspect:async products=>{
    const {app,info}=await productInfo(products,run,true);
    const assets=JSON.parse(await run('xcrun',['assetutil','--info',join(app,'Assets.car')],'无法读取发布版图标资源。'));
    const issues=distributionIssues(info,assets);
    if(!Array.isArray(assets)||!assets.some(a=>a.AssetType==='Icon Image'&&a.PixelWidth>=1024))
      issues.push('未找到 1024 像素的 App 图标。');
    return {app,info,issues};
  }};
}
