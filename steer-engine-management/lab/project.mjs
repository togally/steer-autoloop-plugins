// 接入演练由主 Agent 规划仓库，私有配置只提供能力和参考资料。任务文字不能改变写入位置或 Git 权限。
import {execFileSync} from 'node:child_process';
import {existsSync,lstatSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {join,dirname,resolve} from 'node:path';
import {trustedPath} from '../private-path.mjs';
import {dir,hash,load,manifest,uuid} from './files.mjs';
import {validDevelopmentBranch} from './existing-remote.mjs';
import {prepareSources} from './project-source.mjs';
import {ToolUnavailable} from './limitations.mjs';
import {probeBrowser} from './browser-check.mjs';
import {checkJava} from './check-java.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {buildIOS} from './ios-build.mjs';
import {checkIOS} from './check-ios.mjs';
import {touchPlan,replayTouch,validScreens} from './ios-touch.mjs';
import {checkTargetCount,maxPlanTargets,planProject,validateBasis} from './planning.mjs';
import {needsPair,pairContract,targetsFor,webEvidence} from './integration.mjs';
import {checkRegression} from './regression.mjs';
import {nativeEnvironment,verificationCache} from './incremental.mjs';

const plain=x=>typeof x==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(x);
const line=(x,max=4000)=>typeof x==='string'&&x.trim().length>0&&x.length<=max&&!x.includes('\0');
const requireThat=(yes,why)=>{if(!yes)throw Error(why);};
const segment=x=>plain(x)&&!/^((con|aux|prn|nul|lpt\d|com\d)|target|dist|build|node_modules|coverage)$/i.test(x);
export function validatePlan(plan,{existing=false}={}){
  requireThat(Array.isArray(plan?.repositories)&&plan.repositories.length>0&&plan.repositories.length<=maxPlanTargets,
    '请提供有效仓库清单');
  const seen=new Set();
  for(const [index,repo] of plan.repositories.entries()){
    requireThat(segment(repo?.path),'仓库路径无效');
    requireThat(!seen.has(repo.path.toLowerCase()),'仓库名称重复');
    seen.add(repo.path.toLowerCase());
    if(repo.targets!==undefined){
      checkTargetCount(repo,index);
      requireThat(repo.tool===undefined&&repo.kind===undefined,'仓库的 targets 不能与旧版 tool 或 kind 混用');
      const paths=[];
      for(const target of repo.targets){
        requireThat(['java','ios','docs','web'].includes(target?.tool),'当前节点不支持该验证工具');
        const p=target.dir;
        requireThat(p==='.'||typeof p==='string'&&p.split('/').length<=6&&p.split('/').every(segment),'目标目录无效');
        const prefix=p==='.'?'':p.toLowerCase()+'/';
        requireThat(!paths.some(x=>(x.tool===target.tool||x.tool!=='docs'&&target.tool!=='docs')&&
          (x.prefix.startsWith(prefix)||prefix.startsWith(x.prefix))),'相同或嵌套的构建目标无法隔离');
        paths.push({prefix,tool:target.tool});
      }
    }else requireThat(repo.kind==='code'?['java','ios'].includes(repo.tool):repo.kind==='docs'&&repo.tool==='docs',
      '仓库验证器无效');
    requireThat(existing?validDevelopmentBranch(repo.branch):plain(repo.branch),'请明确仓库基准分支');
  }
  const targets=targetsFor(plan.repositories),web=targets.filter(row=>row.tool==='web');
  requireThat(targets.length<=maxPlanTargets,'各仓合计 '+targets.length+' 个验证目标，最多 '+maxPlanTargets+' 个');
  if(web.length||plan.delivery==='web'){
    requireThat(web.length===1&&plan.delivery==='web'&&targets.every(t=>['web','docs'].includes(t.tool)),
      '新建项目的浏览器检查需要唯一网页入口，不能与 iOS 或 Java 混合验证');
    const entry=web[0].path+'/index.html';
    if(plan.entry!==undefined||plan.planDigest)requireThat(plan.entry===entry,'网页交付入口与计划不符');
    plan.entry=entry;
  }
  if(plan.parts)requireThat(JSON.stringify(plan.parts)===JSON.stringify(plan.repositories.map(r=>r.path)),'仓库清单已变更');
  requireThat(line(plan.instructions,6500)&&Array.isArray(plan.checklist)&&plan.checklist.length>0&&
    plan.checklist.length<=30&&plan.checklist.every(x=>line(x,450)),'缺少项目约束或可验收的使用场景');
  validateReferences(plan);
  return plan;
}
function validateReferences(plan){
  requireThat((plan.references??[]).length<=30&&Array.isArray(plan.references??[])&&
    (plan.references??[]).every(x=>/^[\p{L}\p{N}_-]{1,80}\.(?:html|js|css|json|md|txt|png)$/u.test(x?.name)&&
    /^[a-f0-9]{64}$/.test(x.digest)),'项目基线清单无效');
  return plan;
}

// 独立的裸仓库由 Worker 持有，模型只能写工作区；不继承凭据、配置、远端或客户端钩子。
function git(repo,args,input){
  const env={PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',
    GIT_TERMINAL_PROMPT:'0',GIT_AUTHOR_NAME:'Steer Worker',GIT_COMMITTER_NAME:'Steer Worker',
    GIT_AUTHOR_EMAIL:'worker@local.invalid',GIT_COMMITTER_EMAIL:'worker@local.invalid'};
  if(process.platform==='win32')env.SystemRoot=process.env.SystemRoot;
  try{return execFileSync('git',['-c','core.hooksPath='+join(repo,'no-hooks'),...args],{
    cwd:repo,input,env,timeout:12000,windowsHide:true,stdio:['pipe','pipe','pipe']}).toString().trim();}
  catch{throw Error('本机独立仓库初始化或保存失败');}
}
const ref='refs/heads/codex/worker-candidate';
function repoRoot(cwd,name){
  return dir(join(dir(join(dirname(cwd),'repositories')),name+'.git'));
}
function readHead(repo){
  return git(repo,['for-each-ref','--format=%(objectname)',ref]);
}
function checkedFile(path,expected){
  const s=lstatSync(path);
  requireThat(s.isFile()&&s.nlink===1&&s.size<=8*1024*1024&&realpathSync.native(path)===path,'基线文件或源码不安全');
  const buf=readFileSync(path);
  requireThat(hash(buf)===expected,'项目文件在核对后发生变化');
  return buf;
}
function reference(home,cwd,plan,init){
  if(!plan.references?.length)return;
  const root=dir(join(cwd,'.reference'));
  for(const {name,digest} of plan.references){
    const dest=join(root,name);
    if(init&&!existsSync(dest))writeFileSync(dest,checkedFile(join(home,'baseline',name),digest),{flag:'wx',mode:0o400});
    checkedFile(dest,digest);
  }
}
function checkpoint(cwd,row,files){
  const repo=repoRoot(cwd,row.path),prior=readHead(repo);
  // 按本轮清单重建索引，避免上轮已删除文件再次进入提交。
  git(repo,['read-tree','--empty']);
  const index=[];
  for(const f of files){
    const name=f.name.slice(row.path.length+1);
    const data=checkedFile(join(cwd,f.name),f.digest);
    const oid=git(repo,['hash-object','--no-filters','-w','--stdin'],data);
    index.push('100644 '+oid+'\t'+name+'\0');
  }
  git(repo,['update-index','-z','--index-info'],Buffer.from(index.join('')));
  const tree=git(repo,['write-tree']);
  if(prior&&git(repo,['rev-parse',prior+'^{tree}'])===tree)return prior;
  const commit=git(repo,['commit-tree',tree,...(prior?['-p',prior]:[]),'-m','保存通过本地验证的候选版本']);
  git(repo,['update-ref',ref,commit,prior||'0'.repeat(commit.length)]);
  return commit;
}

const rules=[
  'web 工具可验证离线交互网页。以验证目标目录下的 index.html 为入口，使用同目录或子目录中的 html、css、js、mjs 或 json 文本，每份最多 128 KiB。浏览器禁止联网、外部依赖、导航和原生弹窗。只支持一个 web 目标，可随附文档，不与原生工程混合。',
  '仅向分配仓库写入源码。Worker 自行管理本地 Git，不在模型中执行 Git。真实样本、凭据和安装包不进入仓库。.reference 内为用户原型和输入，只读，不得照搬到源码仓。',
  'iOS 工具支持标准 SwiftUI Xcode 应用工程，Swift 5 语言模式、iOS 17、单 App 目标、共享 scheme、可覆盖自动开发签名，提供所需图标及权限说明。无外部依赖、XcodeGen、Pods、自定义构建脚本或插件。由受控 Mac 编译签名。',
  '模拟器构建不能替代点击测试，只有实测回执覆盖的步骤可称已点验。',
  'Java 检查器使用纯 JDK 21，无第三方依赖，编译 src/main/java 和 src/test/java，入口 src/test/java/SmokeTest.java 默认包，执行 java -ea SmokeTest。仅在隔离测试运行期间，若需监听，只能在 127.0.0.1 上使用环境变量 STEER_TEST_PORT 指定的端口。测试用临时存储，服务端不预置密钥。',
  'docs 检查器核对目标下的可读文本，内容由独立审查核对。工具能力只限定实测范围，不决定交付内容或仓库结构。'
];
function policy(home){
  const path=join(home,'project.json');
  requireThat(existsSync(path)&&trustedPath(path,lstatSync(path)),'缺少本机私有项目设置');
  const cfg=load(path);
  requireThat(cfg.version===1&&line(cfg.instructions,4200)&&!cfg.repositories,'只允许配置能力和基线，仓库由主 Agent 规划');
  return cfg;
}

// 立项时交出需保留的行为及其来源，防止换端重做时只看新要求而漏掉既有入口。
function inheritBaseline(cfg,json){
  const names=new Set((cfg.references??[]).map(f=>f.name));
  if(!names.size)return [];
  const rows=json.baseline;
  requireThat(Array.isArray(rows)&&rows.length>0&&rows.length<=30,'需要对照基线');
  return rows.map(item=>{
    requireThat(names.has(item?.source)&&line(item.keep,300)&&line(item.verify,350),'请说明基线出处、应保留的行为与验证方法');
    return {source:item.source,keep:item.keep,verify:item.verify};
  });
}

// 独立工程在送审前跑完整模拟器构建。签名只在本机另行请求。
async function checkApplication(options){
  const types=await checkIOS(options);
  if(types.status!=='pass')return types;
  const tmp=realpathSync.native(mkdtempSync(join(tmpdir(),'lab-native-')));
  try{
    const {status,summary,app,bundleId}=await buildIOS({...options,out:tmp});
    if(status==='pass'&&options.touch){
      const touch=await replayTouch({plan:options.touch,app,bundleId,signal:options.signal});
      return {status:touch.status,summary:touch.summary,touch};
    }
    return {status,summary:types.summary+' '+summary};
  }finally{rmSync(tmp,{recursive:true,force:true,maxRetries:2});}
}
function snapshot(cwd,root,items,prefix){
  for(const item of items){
    const to=join(root,item.name.slice(prefix.length+1));
    dir(dirname(to));
    writeFileSync(to,checkedFile(join(cwd,item.name),item.digest),{flag:'wx',mode:0o600});
  }
}
async function checkPair(options){
  return (await import('./check-pair.mjs')).checkPair(options);
}
export function projectHooks(home,{ios=checkApplication,java=checkJava,pair=checkPair,distribution=false,production=false,environment,probe=probeBrowser}={}){
  const begin=verificationCache(environment??(({groups,touch})=>nativeEnvironment({
    ios:groups.some(g=>g.row.tool==='ios')&&(ios===checkApplication||pair===checkPair&&groups.length>1),
    java:groups.some(g=>g.row.tool==='java')&&(java===checkJava||pair===checkPair&&groups.length>1),
    touch
  })));
  function identify(task,cwd){
    requireThat(uuid(task.id)&&task.scope===(production?'formal':'rehearsal')&&cwd===join(home,'tasks',task.id,'work')&&
      realpathSync.native(cwd)===cwd,'项目工作区与本单不符');
    const cfg=policy(home);
    const plan=task.project||task.proposal;
    // 新任务采用当前规则，旧任务核实立项时保存的规则原文。工具升级不能重写既有约定。
    const revision=hash(JSON.stringify([cfg,task.catalog.revision,plan?plan.rules:rules]));
    if(plan)requireThat(plan.revision===revision,'项目配置已变更，请核对原任务基线');
    return {cfg,plan,revision};
  }

  async function prepareProject(options){
    const {task,cwd,signal}=options;
    if(!task.project&&task.proposal?.basis&&task.proposal.basis.inputs!==task.messages.filter(m=>m.role==='user').length)
      delete task.proposal;
    const {cfg,plan,revision}=identify(task,cwd);
    validateReferences(cfg);
    if(production)await prepareSources(home,options);
    reference(home,cwd,cfg,!plan);
    const selected=validatePlan(plan??await planProject(options,{cfg,revision,rules,inheritBaseline,validatePlan,production}));
    validateBasis(task,selected);
    identify(task,cwd);
    reference(home,cwd,selected,false);
    // 按项目实际需要在接单进程重测。失败时保留已保存的方案和已有成果，继续时先重测。
    if(production&&selected.delivery==='web'){
      task.phase='检查浏览器启动、操作和重载';
      options.save?.();
      const ready=await probe({signal});
      signal.throwIfAborted();
      if(ready.status==='skip')throw new ToolUnavailable('浏览器自检',ready.summary);
      requireThat(ready.status==='pass',ready.summary);
    }
    const repositories=[];
    for(const row of selected.repositories){
      signal.throwIfAborted();
      const gitDir=repoRoot(cwd,row.path);
      dir(join(cwd,row.path));
      if(!existsSync(join(gitDir,'HEAD')))git(gitDir,['init','--bare','--initial-branch='+ref.slice(11),'.']);
      repositories.push({...row,head:readHead(gitDir)||null});
    }
    const receipt={local:true,remote:false,verified:repositories.map(r=>r.path),branch:ref.slice(11)};
    if(!task.project?.receipt){
      task.messages.push({role:'lead',text:'Worker 已在本机建好并核对 '+repositories.length+
        ' 个独立 Git 仓库。候选版本通过检查后会分别保存，未推送到远端。',at:new Date().toISOString()});
    }
    return {...selected,repositories,receipt};
  }
  async function verifyProject({task,cwd,files,signal,handoff,force=false}){
    const input=task.inputSeq,evidence=task.evidenceRevision??0;
    const {plan}=identify(task,cwd);
    validatePlan(plan);
    validateBasis(task,plan);
    reference(home,cwd,plan,false);
    const fix=summary=>({status:'fix',summary});
    if(files.some(f=>!plan.parts.includes(f.name.split('/')[0])||!f.name.includes('/')))
      return fix('存在未分配到仓库的文件，请移到项目约定的仓库中');
    const targets=targetsFor(plan.repositories);
    const code=targets.filter(row=>row.kind==='code');
    const selected=handoff?code.filter(row=>handoff.includes(row.path)):targets;
    // 允许随仓说明、许可证等。不能把其他目录下未被检查的源码随文档一并提交。
    for(const file of files){
      const tool=/\.java$/i.test(file.name)?'java':/\.(swift|pbxproj)$/i.test(file.name)?'ios':null;
      if(tool&&!code.some(t=>t.tool===tool&&file.name.startsWith(t.path+'/')))
        return fix('有源码不在对应的验证目标内，请核对目录和工具');
    }
    const touch=handoff?undefined:touchPlan(home,task.id,plan.repositories,task.nativeSuite);
    requireThat(selected.length,'没有需要交接的验证目标');
    const groups=selected.map(row=>({row,items:files.filter(f=>f.name.startsWith(row.path+'/'))}));
    const cache=await begin({task,cwd,files,groups,plan,distribution,touch,handoff,force,
      read:f=>checkedFile(join(cwd,f.name),f.digest)});
    const verified=cache?.check??((key,run)=>run());
    const screensOK=observed=>!touch||validScreens(home,task.id,touch,observed);
    signal.throwIfAborted();
    const outcomes=await Promise.all(groups.map(async({row,items})=>{
      if(!items.length)return fix('验证目标为空');
      if(row.tool==='web'){
        if(!items.some(f=>f.name===plan.entry&&f.preview&&f.size>0))return fix('交付目标缺少可预览的 index.html');
        if(handoff)return {status:'pass',summary:'交接入口存在，待浏览器实测'};
        if(!webEvidence(task,files))return fix('缺少本轮对应页面及场景的实测回执');
        return {status:'pass',summary:'本轮浏览器场景已核对'};
      }
      if(row.kind==='docs'){
        const readable=items.some(f=>/\.(md|txt|html|adoc|rst)$/i.test(f.name)&&f.size>0&&
          checkedFile(join(cwd,f.name),f.digest).toString('utf8').trim().length>0);
        return readable?{status:'pass',summary:'已找到说明文件，内容由独立审查核对'}:fix('约定目录缺少可读说明文件');
      }
      // 同单同环境的有效通过记录才能复用。所有文件仍须核验、扫描并提交。
      const activeTouch=touch?.repo===row.repo&&row.tool==='ios'?touch:undefined;
      return verified(row.path,async()=>{
        const root=realpathSync.native(mkdtempSync(join(tmpdir(),'lab-input-')));
        try{
          snapshot(cwd,root,items,row.path);
          if(row.tool==='ios')return await ios({cwd:root,signal,distribution,touch:activeTouch});
          return await checkRegression({root,cwd,repo:row.path===row.repo?row.repo:hash(row.path),input,signal,check:java});
        }finally{rmSync(root,{recursive:true,force:true,maxRetries:2});}
      },prior=>!activeTouch||screensOK(prior.touch));
    }));

    signal.throwIfAborted();
    const summary=outcomes.map((r,i)=>groups[i].row.path+' · '+groups[i].row.tool+' · '+r.status+' · '+r.summary.slice(0,1300)).join('\n');
    const failed=outcomes.map((r,i)=>r.status==='pass'?-1:i).filter(i=>i>=0);
    if(failed.length)return {status:outcomes.some(r=>r.status==='skip')?'skip':'fix',summary,
      ...(outcomes.some(r=>r.integrityFailure||r.touch?.integrityFailure)?{integrityFailure:true}:{}),
      ...(touch?{touch:{status:'unverified',planDigest:hash(JSON.stringify(touch))}}:{}),
      targets:failed.map(i=>groups[i].row.path)};
    requireThat(JSON.stringify(manifest(cwd))===JSON.stringify(files),'验证期间源码发生变化，请重新验证');
    for(const f of files){
      const data=checkedFile(join(cwd,f.name),f.digest);
      if(/\.(?:ipa|jar|mobileprovision|p12|jks|p8|keystore|key|cer|pem)$/i.test(f.name)||
        /-----BEGIN [^\n]*PRIVATE KEY|Bearer [a-zA-Z0-9._-]{20}|(?:gh[pousr]_|sk-)[a-zA-Z0-9_-]{22}/.test(data.toString()))
        return fix('交付中包含凭据或安装包，请改用外部注入');
    }
    if(handoff&&(!needsPair(plan)||selected.length!==code.length))
      return {status:'pass',summary};
    let integration;
    if(needsPair(plan)){
      if(['ios','java'].some(tool=>groups.filter(g=>g.row.tool===tool).length!==1))
        return {status:'skip',summary:'有多个同类客户端或服务，未确定联调配对关系'};
      const result=await verified('@pair',async()=>{
        const root=realpathSync.native(mkdtempSync(join(tmpdir(),'lab-pair-input-')));
        try{
          const options={signal};
          for(const tool of ['ios','java']){
            const matches=groups.filter(g=>g.row.tool===tool);
            options[tool]=dir(join(root,tool));
            snapshot(cwd,options[tool],matches[0].items,matches[0].row.path);
          }
          return await pair(options);
        }finally{rmSync(root,{recursive:true,force:true,maxRetries:2});}
      });
      signal.throwIfAborted();
      if(result?.status!=='pass')return {status:result?.status==='fix'?'fix':'skip',
        ...(!['fix','skip'].includes(result?.status)||result.integrityFailure?{integrityFailure:true}:{}),
        summary:'多端联调未通过。'+String(result?.summary??'缺少回执').slice(0,450)+'\n'+pairContract};
      integration={status:'pass',summary:result.summary.slice(0,450)};
      requireThat(JSON.stringify(manifest(cwd))===JSON.stringify(files),'联调期间源码有变化');
    }
    if(task.inputSeq!==input||(task.evidenceRevision??0)!==evidence||cache&&!cache.current())
      return fix('检查期间收到新意见或用例已变化，按最新要求复验');
    if(handoff)return {status:'pass',summary:'交接联调通过 · '+integration.summary+'\n'+summary,integration};
    if(JSON.stringify(touch)!==JSON.stringify(touchPlan(home,task.id,plan.repositories,task.nativeSuite)))
      return {status:'skip',integrityFailure:true,summary:'检查期间模拟器验证计划已变化，尚未提交。'};
    const observed=touch&&outcomes[groups.findIndex(g=>g.row.repo===touch.repo&&g.row.tool==='ios')]?.touch;
    if(touch&&(observed?.status!=='pass'||observed.digest!==hash(JSON.stringify(touch.steps))||!screensOK(observed)))
      return {status:'skip',integrityFailure:true,summary:'缺少当前模拟器交互回执，尚未提交。'};
    validateBasis(task,plan);
    const commits=plan.repositories.map(row=>({path:row.path,
      sha:checkpoint(cwd,row,files.filter(f=>f.name.startsWith(row.path+'/')))}));
    cache?.commit();
    const reuse=cache?.reuse??[];
    const reused=reuse.length?'复用本单此前实测 · '+reuse.map(r=>r.target==='@pair'?'跨端联调':r.target).join('、')+'。未重复执行这些检查。\n':'';
    return {status:'pass',...(reuse.length?{reuse}:{}),summary:reused+(integration?'多端联调通过 · '+integration.summary+'\n':'')+summary+
      '\n本地候选 '+commits.map(r=>r.path+'@'+r.sha.slice(0,10)).join(' '),commits,integration,planDigest:plan.planDigest,
      ...(touch?{touch:{...observed,planDigest:hash(JSON.stringify(touch))}}:{})};
  }
  // 按验证目标检查交接。分段结果不得签发最终回执或提交。
  // 本机受信配置和工作区分开管理。失败回执也须能区分测试方案的变化。
  verifyProject.retryPlan=task=>{
    const plan=touchPlan(home,task.id,task.project.repositories,task.nativeSuite);
    if(!plan||!task.verification?.targets?.includes(plan.repo))return;
    return hash(JSON.stringify(plan));
  };
  verifyProject.supportsHandoff=true;
  return {prepareProject,verifyProject};
}
