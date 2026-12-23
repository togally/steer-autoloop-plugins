// 只传递运维预置的公开依赖。任务不能指定下载地址、节点路径或安装命令。
import {createHash} from 'node:crypto';
import {lstat,readFile,realpath,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {trustedPath} from './private-path.mjs';
import {toolCommand} from './rd-request.mjs';
import {captureStep} from './development-preflight.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
export const maxBundle=60*1024*1024;
async function regular(path,max,privateFile=false){
  const s=await lstat(path);
  if(!s.isFile()||s.nlink!==1||!s.size||s.size>max||await realpath(path)!==path||
      privateFile&&!trustedPath(path,s))throw Error('依赖文件无效');
  return readFile(path);
}

export async function frontendKey(dir){
  const manifest=await regular(join(dir,'package.json'),256*1024);
  const lock=await regular(join(dir,'package-lock.json'),4*1024*1024);
  return digest([process.platform,process.arch,process.versions.modules,digest(manifest),digest(lock)].join('/'));
}

// 测试岗位使用模板键与分支策略配对，和流程中的显示序号无关。三种离线工具共用这份映射。
export function verificationStep(i){
  const c=i.config;
  if((c?.stepType||c?.type)!=='rd.verify'||i.authorizedAction!==false||i.authorization||
      i.readOnly||i.rerunOf||i.returnToReview!=null||i.review||i.codeReview||i.repair||
      i.documentationDelivery!=null||i.quality?.documentScope||i.codeDelivery!=null)return false;
  const policy=i.branchPolicy?.skill;
  return [10,11].includes(c.key)&&policy==='@role/steer-branch-management'||
    [12,14,22,23].includes(c.key)&&policy==='@role/steer-branch-integration';
}

// 工具在任务沙箱内由执行者显式运行，节点不会执行检出项目的 npm 脚本。
export function buildGuide(prefix,name,windows=process.platform==='win32'){
  if(windows)return '在工作区根使用 Node 24 或更高版本。执行 node -e "require(\'node:fs\').cpSync(\''+prefix+'\',\'.steer-build/web\',{recursive:true})" ，'+
    '再用 tar.exe -xzf '+name+' -C .steer-build/web 解开已核验的本机依赖包。';
  return '若需核验网页代码，在工作区根用 mkdir -p .steer-build/web && cp -R '+prefix+'/. .steer-build/web/ && tar -xzf '+name+' -C .steer-build/web ，'+
    '在工作区根用 gzip -dc .steer-node.gz >.steer-build/node && chmod 700 .steer-build/node ，仅在当前离线构建进程 export PATH="$PWD/.steer-build:$PATH" OPENSSL_CONF=/dev/null 。';
}

export async function supplyFrontend(scope,job){
  const i=scope.input;
  if(scope.draftWorker&&process.platform==='darwin'&&i.config?.key===9&&i.githubDelivery&&i.handoff&&
     !i.kickoff&&!i.alignment&&!i.analysis&&!i.authorizedAction&&!i.migration&&!i.deliveryOnly){
    job.rule.prompt+='\n若交付 iOS 原生 Swift 应用，先确认工程和最低系统版本。在 .steer-build 设置独立的 HOME 和 TMPDIR，CLANG_MODULE_CACHE_PATH 和 -module-cache-path 均指向 .steer-build/cache。'+
      '按当前 Xcode 的 iPhoneSimulator 版本化 SDK 实际路径设置 SDKROOT 和 -sdk，使用 swiftc -target 对应架构-apple-ios最低版本-simulator -parse-as-library -emit-executable -Xlinker -no_adhoc_codesign，'+
      '对实际 App 源码分别执行 Debug（-Onone -D DEBUG）和 Release（-O）编译与链接，独立复测纯逻辑。仅依据真实运行结果报告；链接不代表启动、签名、登录、推送或真机通过。';
  }
  const comparison=captureStep(i)&&(!!i.captureRecheck||
    i.quality?.due?.some?.(item=>item.kind==='browser'&&/截图|留图|取图|截屏/.test(item.action)));
  if(comparison)job.rule.prompt+='\n沿用本轮草稿和交接，核实改前页面与交付原型，在两种宽度分别用 --capture before 和 --capture after 留图，'+
    '将配对的 PNG 与最终 HTML 一并交付，记录每组的来源版本、场景与模拟数据。实测另跑，隔离截图不代表实盘。无法取得真实旧版时保留受阻，不能用新稿重绘旧版。';
  if(!scope.draftWorker||!i.githubDelivery||!i.handoff||i.kickoff||i.analysis||i.migration||i.alignment||
      i.authorizedAction||i.deliveryOnly||i.documentationDelivery||i.quality?.documentScope||scope.inquiry||
      ![24,32,13].includes(i.config?.key)&&!verificationStep(i)&&!comparison)return;
  // 依赖包是沙箱输入，不在 Git 工作树内，在拍摄只读基线前写入。未命中不能当成构建通过。
  for(const repo of scope.repos||[]){
    if(repo.kind!=='code'||repo.dir!==join(scope.cwd,repo.prefix)||!/^code\/[\w.-]+\/[\w.-]+$/.test(repo.prefix)||
        repo.prefix.split('/').some(s=>s==='.'||s==='..'))continue;
    try{
      const key=await frontendKey(repo.dir);
      const base=join(scope.home,'steer-node','frontend',key);
      const sha=(await regular(base+'.sha256',65,true)).toString().trim();
      if(!/^[a-f0-9]{64}$/.test(sha))continue;
      const bytes=await regular(base+'.tgz',maxBundle,true);
      const runtime=await regular(base+'.node.gz',maxBundle,true);
      if(createHash('sha256').update(bytes).update(runtime).digest('hex')!==sha)continue;
      if(process.platform!=='win32')await writeFile(join(scope.cwd,'.steer-node.gz'),runtime,{mode:0o400,flag:'wx'});
      const name='.steer-web-'+key+'.tgz';
      await writeFile(join(scope.cwd,name),bytes,{mode:0o400,flag:'wx'});
      scope.frontendCache={key,sha,prefix:repo.prefix};
      job.rule.prompt+='\n本轮已提供与 '+repo.prefix+' 检出时两份 npm 清单完全匹配的离线依赖包 '+name+'。'+
        buildGuide(repo.prefix,name)+
        '在副本内按项目执行测试和构建（Vite 项目可用 node --test tests/*.test.js 和 node node_modules/vite/bin/vite.js build）。'+
        '每次复验前同步最新文件，修改只交原仓源码。不得联网，不得把缓存、副本或产物放进仓库或交接。清单变更后不可沿用旧依赖。'+
        '记录运行结果。离线构建不能证明真实联调通过。';
      if(comparison)job.rule.prompt+='\n若旧原型不覆盖改前页面，在上述副本中直接导入未修改的检出组件，以离线样例数据、项目样式和构建工具打成自包含的 .steer-build/web/.steer-before.html。'+
        '只在副本内准备入口、依赖与样例。工作区根目录用 '+toolCommand('verify')+' .steer-build/web/.steer-before.html --capture before，可按提示追加单路径。'+
        '不要交付打包页，不要改仓库里的应用代码。';
      return;
    }catch{ /* 未预置、摘要不符或只读时保留原有核验路径，不改变验收规则。 */ }
  }
}
