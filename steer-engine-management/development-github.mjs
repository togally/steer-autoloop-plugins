import {canInspectIndent,markIndentCandidate,canDeliverTree,requiresIndentTest} from './rd-merge-guard.mjs';
import {autoReconcileHint,checkAutoReconcile,checkPermit,prepareReconcile,reconcileHint,requireReconciled} from './rd-reconcile.mjs';
import {checkParallel,serialPublish} from './rd-migrations.mjs';
import {stageRenumber} from './rd-renumber.mjs';
import {swiftCache,NetworkFailure,pushWithReadback} from './delivery-recovery.mjs';
import {hasGuidance} from './development-guidance.mjs';
import {captureName,captureStep,documentationAsset,documentationFile,documentationText,frontendRecheckAllowed} from './development-preflight.mjs';
import {gh,githubAccount,gitCommand} from './github-account.mjs';
import {trustedPath} from './private-path.mjs';
import {windowsPath} from './windows-worker.mjs';
// 仅可信 Worker 进程访问 GitHub。执行器只看到检出的文件，Git 元数据和凭据不在工作区内。
import {writeFileSync} from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync, readFileSync, mkdirSync, mkdtempSync, realpathSync, lstatSync, unlinkSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const exec = promisify(execFile);
const windows = process.platform==='win32';
const oid = /^[0-9a-f]{40}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const repo = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/;
const branch = /^[A-Za-z0-9][A-Za-z0-9_./-]{0,126}$/;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export class DeliveryError extends Error {}
export const KICKOFF_POLICY='@role/steer-kickoff-readonly';
export class BranchConflictError extends DeliveryError {
  constructor(path) {
    super(path+' · 任务分支与派单版本不一致，请核对上轮交付或外部提交后重试');
  }
}

// Git 路径一律为斜杠。禁止设备、短路径、数据流、分隔符别名和 Windows 保留目录。
export function windowsGitPath(name){
  return typeof name==='string'&&!/[\\\uFFFD]/.test(name)&&!name.endsWith('/')&&windowsPath('~/'+name)&&
    !name.split('/').some(part=>/^\.git$|~[0-9]+(?:\.|$)/i.test(part));
}

// NTFS 默认不区分大小写。落盘前连同目录一起核对，防止覆盖同名文件、模拟链接或越过仓库边界。
export function checkWindowsIndex(index){
  const entries=new Map();
  for(const record of index.split('\0')){
    if(!record)continue;
    const match=/^100(?:644|755) [0-9a-f]{40} 0\t(.+)$/.exec(record);
    if(!match||!windowsGitPath(match[1]))throw new DeliveryError('Windows 不能安全检出此路径、链接或子模块');
    const parts=match[1].split('/');
    let full='';
    for(const [i,part] of parts.entries()){
      full+=part+(i===parts.length-1?'':'/');
      const key=full.replace(/\/$/,'').toUpperCase();
      if(entries.has(key)&&entries.get(key)!==full)throw new DeliveryError('Windows 检出存在同名路径冲突');
      entries.set(key,full);
    }
  }
}

export function validate(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 32) throw new DeliveryError('请核对 GitHub 仓库清单');
  const seen = new Set();
  for (const r of rows) {
    const key = String(r?.kind + '/' + r?.path).toLowerCase();
    if (!['code','docs'].includes(r?.kind) || typeof r.path !== 'string' || !repo.test(r.path)
        || /\/(?:\.|\.\.)$/.test(r.path) || typeof r.branch !== 'string' || !branch.test(r.branch)
        || /\.\.|\/\.|\/\/|[./]$|\.lock(?:\/|$)/.test(r.branch) || seen.has(key)
        || windows&&(!windowsGitPath(r.path)||!windowsGitPath(r.branch))) {
      throw new DeliveryError('GitHub 仓库、用途或基准分支无效');
    }
    seen.add(key);
  }
}

// 新一批验收只给尚未合入的仓库保留原分支。分支来自派单，不能由仓库内容或草稿指定。
export function validContinuations(task,branchTask,repositories,items){
  return items===undefined||branchTask!==task&&Array.isArray(items)&&items.length===repositories.length&&
    items.every(c=>c===null||c&&typeof c==='object'&&!Array.isArray(c)&&Object.keys(c).length===2&&
      typeof c.branchTask==='string'&&uuid.test(c.branchTask)&&c.branchTask!==branchTask&&
      typeof c.head==='string'&&oid.test(c.head));
}

export function checkedPins(home,branchTask){
  if(!uuid.test(branchTask))throw new DeliveryError('任务分支编号无效');
  const path=join(home,'steer-node','branch-pins',branchTask+'.json');
  const file=lstatSync(path);
  if(!file.isFile()||file.size>65536||!trustedPath(path,file,0o022)||
      file.nlink!==1||realpathSync(path)!==path)throw new DeliveryError('任务分支基准不可信');
  const pins=JSON.parse(readFileSync(path,'utf8'));
  if(!Array.isArray(pins))throw new DeliveryError('任务分支基准无效');
  return pins;
}

export function checkPriorPins(scope,items){
  const seen=new Map();
  for(const [n,c] of items.entries()){
    if(!c)continue;
    if(!seen.has(c.branchTask))seen.set(c.branchTask,checkedPins(scope.home,c.branchTask));
    const old=seen.get(c.branchTask),row=scope.input.repositories[n],pin=old[n];
    if(old.length!==items.length||pin?.prefix!==row.kind+'/'+row.path||!['main','develop'].includes(pin.branch)||
        pin.task!==(c.branchTask===scope.task?undefined:scope.task)||pin.branchTask!==undefined||
        typeof pin.head!=='string'||!oid.test(pin.head))throw new DeliveryError('续用分支与原任务或仓库不符');
  }
  return seen;
}

// 不读取业务目录的 Git 配置，不接受替换 URL、子模块、hooks 或交互式密码。
export async function git(r, ...args) {
  if(windows&&args[0]==='checkout-index')checkWindowsIndex(await git(r,'ls-files','--stage','-z'));
  try {
    const command=gitCommand(['-c','user.name=Steer Worker','-c','user.email=steer-worker@users.noreply.github.com',...args],r);
    const env={...command.env,GIT_DIR:r.meta,GIT_WORK_TREE:r.dir,
      GIT_LITERAL_PATHSPECS:['check-ignore','log'].includes(args[0])?'0':'1'};
    if (r.commitDate) env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = r.commitDate;
    const large=args[0]==='cat-file'&&args[1]==='blob'||args[0]==='ls-files'&&args[1]==='--stage';
    const {stdout} = await exec(command.program,command.args,
      {cwd:r.meta,env,windowsHide:true,timeout:90000,maxBuffer:large?12*1024*1024:1048576});
    return stdout.trimEnd();
  } catch (error) {
    if(args[0]==='merge-tree'&&args[1]==='--write-tree'&&args[2]==='--no-messages'&&args[3]==='-z'&&
       error.code===1&&!error.stderr&&typeof error.stdout==='string')return error.stdout;
    if (args[0]==='check-ignore' && error.code===1) return false;
    if (args[0]==='grep' && error.code===1 && !error.stderr) return '';
    if (['push','ls-remote'].includes(args[0]) && /Could not resolve host|Connection (?:timed out|reset)|Failed to connect|HTTP (?:502|503|504)|returned error: 50[234]|Operation timed out/i.test(error.stderr||'')) {
      throw new NetworkFailure(r.path+' · GitHub 网络中断，请核对远端版本');
    }
    throw new DeliveryError(r.path + ' · GitHub ' + args[0] + ' 失败，请核对 Worker 的 gh 登录、仓库权限和分支');
  }
}

export async function remote(r,checkBase) {
  // 新增迁移时，随同原有的远端读回一起读取基准，网络重试也使用最新一对提交。
  const baseRef='refs/heads/'+r.branch;
  const names=checkBase?[r.ref,baseRef]:[r.ref];
  const data=await git(r,'ls-remote','--refs',r.url,...names);
  const tips=new Map();
  for(const line of data.split('\n').filter(Boolean)){
    const [hash,ref,...rest]=line.split('\t');
    if(rest.length||!names.includes(ref)||!oid.test(hash)||tips.has(ref))throw new DeliveryError(r.path+' · 远端分支异常');
    tips.set(ref,hash);
  }
  const head=tips.get(r.ref)||'';
  // 上次推送已落地时只核对结果，不能把读回期间的主线变化误报成未推送。
  if(checkBase&&head!==r.after&&head===r.remote)await checkBase(tips.get(baseRef));
  return head;
}

// 本地讨论也用独立快照。Git 元数据留在沙箱外，不挂载原仓库或复用之前的开发工作树。
async function localKickoff(scope){
  const root=mkdtempSync(join(scope.cwd,'round-'));
  scope.cwd=join(root,'workspace');
  mkdirSync(scope.cwd,{mode:0o700});
  const base=scope.baseDir;
  if(!existsSync(join(base,'.git')))return;
  const name=scope.input.branch;
  if(typeof name!=='string'||!branch.test(name)||name.includes('..'))
    throw new DeliveryError('本地项目基准分支无效');
  const r={path:'本地项目',localSource:true,dir:join(scope.cwd,'project'),meta:mkdtempSync(join(root,'git-'))};
  mkdirSync(r.dir,{mode:0o700});
  await git(r,'init','--quiet','--template=');
  await git(r,'fetch','--no-tags','--no-recurse-submodules','--depth=1',base,'refs/heads/'+name);
  scope.base=await git(r,'rev-parse','--verify','FETCH_HEAD^{commit}');
  await git(r,'read-tree',scope.base);
  await git(r,'checkout-index','--all');
}

export async function checkout(scope) {
  const {input} = scope;
  checkAutoReconcile(scope);
  if (!input.githubDelivery) {
    if(input.kickoff)await localKickoff(scope);
    return;
  }
  validate(input.repositories);
  if (!/^[a-f0-9-]{36}$/.test(scope.task) || !/^[1-9]\d{0,18}$/.test(scope.event)) {
    throw new DeliveryError('任务编号无效');
  }
  let policy=input.branchPolicy;
  // 旧事件没有分支策略。仅在运维已逐仓核对并固定本任务版本时，允许与上轮回执完全一致的事件续跑。
  if (!policy && !input.migration && scope.home) {
    const file=join(scope.home,'steer-node','branch-pins',scope.task+'.json');
    if (existsSync(file)) {
      const pins=checkedPins(scope.home,scope.task);
      const heads=JSON.parse(input.previous?.find(item=>item.output)?.output||'{}').github;
      if (!Array.isArray(heads) || heads.length!==pins.length || heads.some((pair,i)=>pair[1]!==pins[i].head)) {
        throw new DeliveryError('旧事件与任务固定版本不一致，请重新派发');
      }
      policy={skill:'@role/steer-branch-management',version:'legacy',heads};
    }
  }
  // 未升级的节点会在策略校验阶段拒绝此事件，避免误启动执行器。
  if(input.deliveryOnly){
    if(policy?.skill!=='@role/steer-delivery-recovery'||!policy.heads||input.migration||input.authorizedAction||
        !input.handoff||input.deliveryOnly!==input.handoff.resumeFrom||(input.config.stepType||input.config.type)!=='rd.develop')
      throw new DeliveryError('本轮不能仅重试交付');
    policy={...policy,skill:'@role/steer-branch-management'};
  }
  const integrate=policy?.skill==='@role/steer-branch-integration';
  // 合并后再改沿用业务任务和归档。只有平台冻结的新分支标识能另开 develop 上的任务分支。
  const branchTask=policy?.branchTask===undefined?scope.task:policy.branchTask;
  const continuations=policy?.continuations;
  const revision=branchTask!==scope.task;
  if(typeof branchTask!=='string'||!uuid.test(branchTask)||!validContinuations(scope.task,branchTask,input.repositories,continuations)||revision&&(
      input.task!==scope.task||input.repositories.some(r=>r.branch!=='develop')))
    throw new DeliveryError('返工分支与任务身份或 develop 基准不符');
  const pins=[];
  let pinFile, saved;
  if (policy) {
    if (!scope.home || input.migration || !policy.version ||
        (!integrate && policy.skill!=='@role/steer-branch-management' &&
          !(input.kickoff===true && policy.skill===KICKOFF_POLICY)) ||
        (policy.heads && (!Array.isArray(policy.heads) || policy.heads.length!==input.repositories.length ||
          policy.heads.some(pair=>!Array.isArray(pair)||pair.length!==2||pair.some(h=>!oid.test(h)))))) {
      throw new DeliveryError('任务分支规则或仓库回执不完整');
    }
    const dir=join(scope.home,'steer-node','branch-pins');
    mkdirSync(dir,{recursive:true,mode:0o700});
    pinFile=join(dir,branchTask+'.json');
    if (windows&&!trustedPath(dir,lstatSync(dir),0o022))throw new DeliveryError('Windows 分支目录权限不符合要求');
    if (existsSync(pinFile)) saved=checkedPins(scope.home,branchTask);
    if (!saved&&continuations)checkPriorPins(scope,continuations);
  }
  const account=await githubAccount(scope.home);
  if (!account) throw new DeliveryError(windows?'请在接单 Worker 绑定 GitHub CLI 并核对登录身份':'请在接单 Worker 上配置 GitHub 账号或 SSH 密钥');
  scope.githubLogin=account.login;
  const root = mkdtempSync(join(scope.cwd, 'round-'));
  scope.cwd = join(root,'workspace');
  mkdirSync(scope.cwd,{mode:0o700});
  scope.repos = [];
  const documents=input.quality?.documentScope===true;
  if(documents)scope.documentProofs=[];
  for (const row of input.repositories) {
    const pos=scope.repos.length;
    const continued=continuations?.[pos];
    const prefix = row.kind + '/' + row.path;
    const ref = 'refs/heads/steer/' + (continued?.branchTask??branchTask) + '/' + row.kind;
    if ('refs/heads/' + row.branch === ref) throw new DeliveryError('基准分支与任务分支冲突');
    const r = {...row, prefix, ref, method:account.method,
      url:(account.method==='ssh'?'git@github.com:':'https://github.com/')+row.path+'.git',
      dir:join(scope.cwd,prefix), meta:mkdtempSync(join(root,'git-'))};
    mkdirSync(r.dir,{recursive:true,mode:0o700});
    if (realpathSync(r.dir)!==r.dir) throw new DeliveryError('GitHub 任务目录冲突');
    await git(r,'init','--quiet','--template=');
    // 同时核对任务与基准分支。专用镜像只加速对象传输，权限和提交始终以在线查询为准。
    const baseRef='refs/heads/'+row.branch;
    const refs=(await git(r,'ls-remote','--refs',r.url,r.ref,baseRef)).split('\n').filter(Boolean);
    const tips=new Map(refs.map(line=>{
      const [hash,name]=line.split('\t');
      if (!oid.test(hash) || ![r.ref,baseRef].includes(name)) throw new DeliveryError(row.path+' · 远端分支异常');
      return [name,hash];
    }));
    r.remote=tips.get(r.ref)||'';
    r.preexisting=!!r.remote;
    // 迁移校验依赖本轮远端基准，与旧任务是否开通自动返工无关。仓库输入不能注入缓存。
    delete r.tree;
    delete r.base;
    delete r.baseRef;
    delete r.migrationFiles;
    delete r.migrationBase;
    if(r.kind==='code'&&tips.has(baseRef))r.migrationBase=tips.get(baseRef);
    const pin=saved?.[pos];
    if (saved && (saved.length!==input.repositories.length || pin?.prefix!==prefix ||
        pin.branch!==row.branch || !oid.test(pin.head) || pin.task!==(revision?scope.task:undefined)||
        pin.branchTask!==continued?.branchTask||pin.fromHead!==continued?.head))
      throw new DeliveryError('任务仓库清单已变化');
    const pair=policy?.heads?.[pos];
    const initial=pair?.[1] || pin?.head || continued?.head;
    if(continued&&(!r.remote||!saved&&r.remote!==initial))throw new BranchConflictError(row.path);
    if(revision&&!saved&&!r.remote&&initial&&initial!==tips.get(baseRef))
      throw new DeliveryError('新分支须从本轮 develop 检出，不能沿用旧分支版本');
    if(input.deliveryOnly&&(!pair||!r.remote||r.remote!==initial))throw new BranchConflictError(row.path);
    // 返工只接续已存在的同一任务分支。禁止在核对草稿前补建或接受其他提交。
    if(input.repair&&(!r.remote||!initial||r.remote!==initial))throw new BranchConflictError(row.path);
    if (policy && (!tips.has(baseRef) || (!r.remote && pair && pair[0]!==pair[1]))) {
      throw new DeliveryError(row.path+' · 基准或已修改的任务分支缺失');
    }
    const selected=r.remote?r.ref:baseRef;
    const expectedHead=tips.get(selected);
    if (!expectedHead) throw new DeliveryError(row.path+' · 缺少基准分支，请核对仓库权限');
    const cache=scope.home && join(scope.home,'steer-node','module-cache',row.path+'.git');
    // 文档验收随原检出读取有界历史。只取本轮受信分支，绝不按文中链接访问网络。
    const checkDocs=documents&&row.kind==='docs';
    // 只从既定的本任务引用多取到前端实作的第一父。不把派单内容当作 ref、URL 或 Git 参数。
    const recheck=frontendRecheckAllowed(input)&&input.frontendRecheck.repository===pos;
    const depth=checkDocs&&r.remote?128:recheck?2+(input.frontendRecheck.successors?.length||0):1;
    const opts=['fetch','--no-tags','--no-recurse-submodules','--depth='+depth];
    if (cache && existsSync(cache) && realpathSync(cache)===cache) {
      const mirror={...r,meta:cache};
      if (await remote({...mirror,localSource:true,url:cache,ref:selected})!==expectedHead) {
        // 基准和任务分支只能快进，镜像过期或分叉时直接使用远端。
        try {await git(mirror,'fetch','--update-head-ok','--no-tags','--no-recurse-submodules',r.url,selected+':'+selected);}
        catch { /* 下方独立核对实际提交 */ }
      }
      if (await remote({...r,localSource:true,url:cache,ref:selected})===expectedHead) {
        await git({...r,localSource:true},...opts,cache,selected);
      } else await git(r,...opts,r.url,selected);
    } else await git(r,...opts,r.url,selected);
    r.before = await git(r,'rev-parse','--verify','FETCH_HEAD^{commit}');
    if (r.before!==expectedHead) throw new DeliveryError(row.path+' · 拉取期间分支已变化');
    if (policy) {
      pins.push({prefix,branch:row.branch,head:initial||r.before,...(revision&&{task:scope.task}),
        ...(continued&&{branchTask:continued.branchTask,fromHead:continued.head})});
      if (r.remote && r.remote!==initial) {
        const subject=await git(r,'log','-1','--format=%s',r.remote);
        const parent=(await git(r,'cat-file','-p',r.remote)).split('\n')[1];
        if (!initial || subject!=='Steer '+scope.task+' '+r.kind+' step '+(input.step+1)+' event '+scope.event
            || parent!=='parent '+initial) throw new BranchConflictError(row.path);
      }
      if (!r.remote && initial && initial!==r.before) {
        // 旧任务未改过该仓库。仅允许从已核验且仍属基准历史的提交补建。
        await git(r,'fetch','--no-tags','--unshallow',r.url,baseRef);
        await git(r,'merge-base','--is-ancestor',initial,r.before);
        r.before=initial;
      }
      if(!integrate)await prepareReconcile(scope,r,baseRef,tips.get(baseRef));
      if (integrate) {
        r.baseRef=baseRef;
        r.base=tips.get(baseRef);
        if (r.base!==r.before) {
          const shallow=await git(r,'rev-parse','--is-shallow-repository');
          await git(r,'fetch','--no-tags',...(shallow==='true'?['--unshallow']:[]),r.url,baseRef,r.remote?r.ref:baseRef);
          if (await git(r,'merge-base',r.before,r.base)!==r.base) {
            if ([15,16,46].includes(input.config.key)) throw new DeliveryError(row.path+' · 基准更新，请重新集成并回归后再提审');
            try { r.tree=await git(r,'merge-tree','--write-tree',r.before,r.base); }
            catch {
              // 仅在真实测试步骤尝试可逐字复演的 Java 缩进冲突，任何歧义仍返回开发解决。
              const conflict=new DeliveryError(row.path+' · 分支集成冲突，需退回开发处理并回归');
              if(!canInspectIndent(scope,r))throw conflict;
              try{
                const {indentMerge}=await import('./rd-indent-merge.mjs');
                r.tree=await indentMerge(r,git);
                markIndentCandidate(r,r.tree);
              }catch{throw conflict;}
            }
          }
        }
      }
    } else {
      const prior = input.previous?.find(item=>item.output)?.output;
      const expected = prior && JSON.parse(prior).github?.[scope.repos.length];
      if (expected && (expected[1]!==r.before && !r.remote || !r.remote && expected[0]!==expected[1])) {
        throw new DeliveryError(row.path+' · 上游提交或基准已变化，请核对');
      }
      if (r.remote) {
        const origin = await git(r,'log','-1','--format=%s',r.remote);
        if (!origin.startsWith('Steer '+scope.task+' '+row.kind+' ') ||
          expected && expected[1]!==r.before && !origin.includes(' step '+(input.step+1)+' event ')) throw new BranchConflictError(row.path);
      }
    }
    await git(r,'update-ref','HEAD',r.before);
    await git(r,'read-tree',r.tree||r.before);
    // 交付时 Git 会刷新文件统计字段。检出时同步统计，以便按完整索引字节核对未变化的临时库。
    await git(r,'checkout-index','--all',...(scope.draftWorker&&policy?.cleanupVersion===1&&!input.kickoff&&!r.tree?['--index']:[]));
    if(checkDocs)scope.documentProofs.push(await documentProof(r,tips.get(baseRef),pair));
    scope.repos.push(r);
  }
  // 只在新检出尚未交给执行器时共享存储。旧工作区、远端和交付凭据均不改动。
  if(process.platform==='darwin'&&scope.draftWorker&&policy?.cleanupVersion===1&&
      !input.kickoff&&!input.deliveryOnly&&!input.migration&&scope.baseDir&&
      dirname(root)===join(scope.baseDir,'.steer-tasks',scope.task)){
    const eligible=scope.repos.filter(r=>!r.tree);
    const changed=await shareCheckout(root,eligible.map(r=>r.prefix));
    for(const r of eligible)if(changed.has(r.prefix))await git(r,'update-index','--refresh');
  }
  // 先校验整组，再持久化基线。空租约确保并发创建不会覆盖现有分支。
  if(input.scopeReceiptEvent!==undefined&&scope.repos.some(r=>!r.remote))
    throw new DeliveryError('原任务分支已不存在，岗位复核不能重建分支');
  if (policy && !input.kickoff) {
    if (!saved) writeFileSync(pinFile,JSON.stringify(pins),{flag:'wx',mode:0o600});
    const verify=async r=>{
      if (await remote(r)!==r.remote) throw new DeliveryError(r.path+' · 任务分支创建后核验失败');
    };
    // 已存在分支只读并行，等同批全部结束再退出。首次创建仍逐仓写入并立即回读。
    const existing=scope.repos.filter(r=>r.remote);
    for(let i=0;i<existing.length;i+=4){
      const results=await Promise.allSettled(existing.slice(i,i+4).map(verify));
      const failed=results.find(v=>v.status==='rejected');
      if(failed)throw failed.reason;
    }
    for (const r of scope.repos) {
      if(r.remote)continue;
      await scope.draftWorker?.checkBranchWrite?.();
      await git(r,'push','--no-follow-tags','--force-with-lease='+r.ref+':',r.url,r.before+':'+r.ref);
      r.remote=r.before;
      await verify(r);
    }
  }
}

export async function shareCheckout(root,prefixes,run=exec){
  if(!prefixes.length)return new Set();
  const script=fileURLToPath(new URL('./rd-share-checkout.py',import.meta.url));
  const before=lstatSync(root,{bigint:true}),name='.steer-clone-'+randomUUID();
  const args=['-I','-B',script,root,String(before.ino),name,...prefixes];
  let output;
  try{
    output=await run('/usr/bin/python3',args,{timeout:15000,maxBuffer:16384});
  }catch(error){
    // 工具缺失时不刷新索引。中断时只处理已经输出过替换标记的仓库。
    output=error;
  }finally{
    // 子进程被终止时可能没有机会清理。只检查本次生成的唯一临时文件名。
    const spare=join(root,name);
    if(existsSync(spare)){
      const current=lstatSync(root,{bigint:true}),file=lstatSync(spare);
      if(current.dev===before.dev&&current.ino===before.ino&&realpathSync(root)===root&&
          file.isFile()&&file.nlink===1&&file.uid===process.getuid())unlinkSync(spare);
    }
  }
  return new Set((output.stdout||'').split('\n').filter(line=>prefixes.includes(line)));
}

// 只向执行器交付已核实的提交号和汇总。历史正文、私有路径、URL 和 Git 元数据均留在沙箱外。
async function documentProof(r,base,pair){
  const prefix='文档检出核对 '+r.prefix+'。';
  if(!pair||!oid.test(base)||r.remote!==r.before||pair[1]!==r.before)
    return prefix+'前版或本轮远端回执不完整，祖先关系未知。';
  const head=r.before, tree=r.tree||head;
  const evidence=[prefix+'已核对远端任务截止提交 '+head+'，检出时远端基准 '+base+'。'];
  try{
    const parents=new Set((await git(r,'rev-list','--max-count=1024',head)).split('\n'));
    const relation=hash=>hash===head?'同一提交':parents.has(hash)?'已核实为截止提交的祖先':'祖先关系未知';
    evidence.push('上轮回执起点 '+pair[0]+'（'+relation(pair[0])+'），基准（'+relation(base)+'）。');
    if(r.tree)evidence.push('本次检出的是合并预览树 '+r.tree+'，尚无合并提交。');
    const {documentEvidence}=await import('./rd-document-proof.mjs');
    evidence.push(...await documentEvidence(git,r,tree,parents,relation));
  }catch{
    evidence.push('历史或固定引用证据不全，未列项未知。');
  }
  return evidence.join('')+'仅核对上述 Git 对象与已列项目。正文含义、附件显示、网页访问及未核项须另验，不能用此摘要替代真实联调。';
}

export const draftRequest=i=>i.branchPolicy?.skill==='@role/steer-branch-integration'&&i.config?.key===46;

export function instructions(scope) {
  if(scope.input.kickoff){
    const sources=scope.repos?.map(r=>r.prefix+' · '+r.before)??(scope.base?['project · '+scope.base]:[]);
    const alignment=scope.input.alignment?
      '这是旧任务对齐。只依据派单中的旧任务摘要、项目快照和本轮交接材料，别打开原任务目录、修改旧分支或自行重启任务。'+
      '在同一 evidence 中再填写 reuse（能保留什么、哪些须重做，1 至 180 字）、restart（建议继续的起点，必须是 alignment.options 里从 0 开始的整数 index）、'+
      'reason（选择该起点的原因，1 至 120 字）。仅建议，等本人决定。steer-kickoff.txt 保持在 1 至 1200 字，使用 UTF-8 纯文本。':'';
    return [hasGuidance(scope.input,'discussion')?'只读沟通。':'只读沟通。先核对项目中相似页面、原型或文档，引用具体已有做法。没有找到就说明缺口。',
      ...sources,'不修改项目，不操作 Git，不交付长文或方案文件。只将一份短讨论记录 steer-kickoff.txt 列入 files。',
      'evidence 填 JSON 字符串，含 scenario（使用例子，260 字内）、reference（现有做法或未找到，180 字内）、'+
      'question（总体建议或直接答复，180 字内）。若本轮派单要求 recommendations，另附完整清单。'+
      '清单须写 outcome 和非空 summary，最终回复首行给出简短结论。'+
      alignment+'信息齐全填 completed，需要本人确认方向由平台处理。'].join('\n');
  }
  if (!scope.repos) return '';
  if(draftRequest(scope.input)&&scope.input.authorizedAction===true&&scope.input.authorization?.trim()){
    return [
      '本轮分两段。你在无凭据的工作区只负责提审前核验。你交回合格清单之后，Steer Worker 才会核对远端、创建或复用草稿并回读链接。',
      ...scope.repos.map(r=>r.prefix+' · '+r.ref+' '+r.before+' → '+r.branch+' '+r.base),
      '逐项核对本人授权范围、交接、验收、分支与目标版本。保留交接逐条核对，根目录只交提审前核验记录 txt。不要改仓库、运行 Git 或访问外部服务。',
      '前置核验通过就填 outcome=completed，说明“提审前核验通过，交给 Steer 提交草稿”。此时没有提审接口、凭据或申请链接属于正常时序，不要等待回执，也不要声称已经提交。',
      '授权不足、未验收、版本冲突或仍有其他真实缺口须填 outcome=blocked 并写明原因。此时 Worker 不提交。'
    ].join('\n');
  }
  return ['已从 GitHub 检出本任务仓库。目录对应关系如下',
    ...scope.repos.map(r => r.prefix+' · '+(r.kind==='code'?'代码':'文档')+' · '+(scope.input.branchPolicy?r.ref:r.branch)+' · '+r.before+(reconcileHint(r)?' 合并预览，待解决冲突 '+r.base:r.tree?' 已集成 '+r.base+'，须验证合并结果':'')),
    ...scope.repos.map(reconcileHint).filter(Boolean),
    ...[autoReconcileHint(scope)].filter(Boolean),
    ...scope.repos.filter(requiresIndentTest).map(r=>r.prefix+' 已核对缩进合并。必须在本轮原树上运行节点 Java 验收，不能改动代码。请复核双方业务行为。'),
    ...(scope.input.quality?.documentScope===true?scope.documentProofs||[]:[]),
    scope.input.documentationDelivery===1?
      '本轮是文档开发。只改一个 docs 文档仓库，按已确认范围交付读者能直接使用的完整 Markdown 正文，'+
      '不要改产品页面、接口、数据库或其他代码仓。核对入口、链接、来源和正文完整性，不能只交计划、说明、报告或目录。'+
      '清单前 4 项必须含本轮改动的正文 .md，路径须含上述完整目录前缀。需要配套本地维护工具时仅用仓库根目录 tools/ 或 scripts/ 下的 .py 或 .mjs。'+
      '完成填 outcome=completed，evidence 用含 implementation=implemented 及具体核验依据 detail 的 JSON 字符串。不能填 notApplicable。受阻如实填 outcome=blocked。':
      '业务代码只改 code 下对应仓库，需求、设计和测试文档只改 docs 下对应仓库。交付路径须含上述完整目录前缀。',
    '编译和测试缓存放在工作区根目录的 .steer-build 下，进入仓库前先取绝对路径。Swift 用 -module-cache-path 指向 .steer-build/cache。缓存不列入清单。',
    '无需运行 Git 或访问凭据。只把本轮要提交的文件及准确摘要列入清单。测试等无修改步骤可在工作区根目录交付核验记录。禁止删除文件。'].join('\n');
}

// 只使用前面已核验、归档的字节。先为所有仓库制备提交，再逐个推送，不会把执行器私自暂存的内容带入。
export async function planPush(scope,files,{verifiedOnly=false}={}) {
  const results = [];
  if (files.some(f=>!scope.repos.some(r=>f.name.startsWith(r.prefix+'/')) &&
      !/^[^/]+[.](?:md|txt|json)$/.test(f.name)&&!(captureStep(scope.input)&&captureName(f.name)))) throw new DeliveryError('请按对应仓库目录交付业务文件');
  for (const r of scope.repos) {
    for (const file of files.filter(f => f.name.startsWith(r.prefix+'/'))) {
      const name = file.name.slice(r.prefix.length+1);
      if(windows&&!windowsGitPath(name))throw new DeliveryError('Windows 交付路径无效');
      if (r.kind==='docs' && !documentationAsset(name,scope.input.documentationDelivery===1)
          || r.kind==='code' && /\.(md|docx)$/i.test(name) && scope.repos.some(repo=>repo.kind==='docs')) {
        throw new DeliveryError(r.path+' · 代码和文档交付目录不匹配');
      }
      const source=join(scope.doc,scope.event,file.name);
      const bytes=Buffer.from(file.content,file.binary?'base64':'utf8');
      // Git blob 自身包含长度和类型。二次比对阻止核验后文件替换。
      const expected=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
      const blob=await git(r,'hash-object','--no-filters','-w','--',source);
      if (blob!==expected || sha(bytes)!==file.sha256) throw new DeliveryError('交付文件核验后发生变化');
      const tracked=await git(r,'ls-files','--stage','--',name);
      if (tracked && !/^100(644|755) [a-f0-9]{40} 0\t/.test(tracked)) throw new DeliveryError('不支持链接或子模块');
      if (!tracked && await git(r,'check-ignore','--',name)) throw new DeliveryError('不能提交忽略文件');
      await git(r,'update-index','--add','--cacheinfo',tracked.slice(0,6)||'100644',blob,name);
    }
    await stageRenumber(r,files);
    await requireReconciled(r,files);
    // 用清单制备的同一个索引复查本轮和原轮，归档不能掩盖清单以外的修改。
    for(const view of scope.sourceWorkspace?[r,{...r,dir:join(scope.sourceWorkspace,r.prefix)}]:[r]){
      if(realpathSync(view.dir)!==view.dir || await git(view,'diff','--no-ext-diff','--name-only','-z'))
        throw new DeliveryError(r.path+' · 有未列入清单的修改或删除，未推送');
      const other=(await git(view,'ls-files','--others','--exclude-standard','-z')).split('\0').filter(Boolean);
      for(const name of other){
        if(r.kind!=='code'||!await swiftCache(view.dir,name))
          throw new DeliveryError(r.path+' · 有未列入清单的修改或删除，未推送');
      }
      scope.excludedCaches=(scope.excludedCaches||0)+other.length;
    }
    if(windows)checkWindowsIndex(await git(r,'ls-files','--stage','-z'));
    const tree=await git(r,'write-tree');
    if(!canDeliverTree(r,tree))throw new DeliveryError('合并树与本轮 Java 实测不一致，未推送');
    // 独立验收针对的是检出树，包括主线合并结果。任何仓库多出修改都需重新实测。
    const original=r.tree||await git(r,'rev-parse',r.before+'^{tree}');
    if(verifiedOnly&&tree!==original)throw new DeliveryError('最终交付与独立实测版本不一致，未领取回执，未推送');
    r.after=r.before;
    if (r.tree || tree!==original) {
      r.after=await git(r,'commit-tree',tree,'-p',r.before,...(r.tree?['-p',r.base]:[]),'-m',
        'Steer '+scope.task+' '+r.kind+' step '+(scope.input.step+1)+' event '+scope.event);
    }
    results.push([r.before,r.after]);
  }
  return results;
}

// 回执最多保留前四份文件。要能从回执找到本轮修改的正文，且只在一个文档仓库产生差异。
export async function documentRepository(scope,files,github){
  const changed=scope.repos.filter((r,i)=>github[i][0]!==github[i][1]);
  const repo=changed[0];
  if(changed.length!==1||repo.kind!=='docs')throw new DeliveryError('本轮必须且只能修改一个文档仓库，未推送');
  const names=new Set((await git(repo,'diff-index','--cached','--name-only','--no-renames','-z',repo.before,'--')).split('\0'));
  for(const file of files.slice(0,4)){
    if(!file.name.startsWith(repo.prefix+'/'))continue;
    const name=file.name.slice(repo.prefix.length+1);
    if(!names.has(name)||!documentationFile(name))continue;
    const body=documentationText(file.content);
    if(!body)continue;
    const tracked=await git(repo,'ls-tree','--name-only','-z',repo.before,'--',name);
    if(!tracked||body!==documentationText(await git(repo,'cat-file','blob',repo.before+':'+name)))return scope.repos.indexOf(repo);
  }
  throw new DeliveryError('清单前 4 项缺少实际文档正文变更，未推送');
}

export async function publish(scope,signal) {
  const policy=scope.input.branchPolicy?.skill;
  const developer=scope.draftWorker&&(policy==='@role/steer-branch-management'||
    scope.input.deliveryOnly&&policy==='@role/steer-delivery-recovery')&&
    [8,13].includes(scope.input.config.key);
  if(developer)return serialPublish(scope.repos,signal,()=>publishChecked(scope,signal,true));
  return publishChecked(scope,signal,false);
}

async function publishChecked(scope,signal,developer){
  const active=await githubAccount(scope.home);
  if (active?.login!==scope.githubLogin || active.method!==scope.repos[0].method) {
    throw new DeliveryError('Worker GitHub 身份已变化，请检查本机登录');
  }
  const migrationChecks=new Map();
  for (const r of scope.repos) {
    if(developer)migrationChecks.set(r,await checkParallel(r,signal||new AbortController().signal));
    if (r.base && await remote({...r,ref:r.baseRef})!==r.base) throw new DeliveryError(r.path+' · 集成时基准更新，请重新测试');
  }
  const proposal=draftRequest(scope.input);
  if (proposal && (scope.input.authorizedAction!==true || !scope.input.authorization?.trim() ||
      active.method!=='gh' || scope.repos.some(r=>r.before!==r.after))) {
    throw new DeliveryError('提审需要本轮授权、GitHub CLI 和已验证的未改动分支');
  }
  const completed=[];
  const continued=new Set(scope.repos.filter((r,n)=>scope.input.branchPolicy?.continuations?.[n]));
  try {
    for (const r of scope.repos) {
      try{
        await pushWithReadback(r,repo=>remote(repo,migrationChecks.get(repo)),async repo=>{
          // 无改动、仅回读的仓库不轮询，普通写入和网络重试都必须重新核对。
          let proposal;
          if(continued.has(repo)){
            const {checkContinuation}=await import('./branch-proposal.mjs');
            proposal=await checkContinuation(repo);
          }
          if(!proposal)await scope.checkActive?.();
          await checkPermit(scope,repo,proposal);
          if(proposal)await scope.checkActive?.();
          signal?.throwIfAborted();
          const lease=continued.has(repo)?['--force-with-lease='+repo.ref+':'+repo.remote]:[];
          await git(repo,'push','--no-follow-tags',...lease,repo.url,repo.after+':'+repo.ref);
        },signal);
      }catch(error){
        if(error instanceof NetworkFailure)throw new DeliveryError(r.path+' · 网络重试已达上限，请核对远端后再交付');
        if(error instanceof DeliveryError||signal?.aborted)throw error;
        throw new DeliveryError(r.path+' · '+error.message);
      }
      if(r.before===r.after)continue;
      completed.push(r.path+' '+r.after.slice(0,12));
    }
    if (proposal) {
      const drafts=[];
      for (const [i,r] of scope.repos.entries()) {
        signal?.throwIfAborted();
        if (r.after!==r.base && await git(r,'rev-parse',r.after+'^{tree}')!==await git(r,'rev-parse',r.base+'^{tree}')) {
          const number=await submitDraft(r,scope.task,async()=>{
            await scope.checkActive?.();
            signal?.throwIfAborted();
          },scope.input.branchPolicy.continuations?.[i]?.branchTask??scope.input.branchPolicy.branchTask);
          drafts.push([i,number]);
        }
      }
      if(!drafts.length)throw new DeliveryError('所有任务分支与基准内容相同，没有可提审的改动');
      return drafts;
    }
  } catch (error) {
    throw new DeliveryError((completed.length?'已推送 '+completed.join('、')+'。':'')+error.message);
  }
}

// 仅供可信节点在核对本轮授权后使用。只复用相同仓库、版本和分支的开放草稿。
export async function submitDraft(r,task,checkActive,branchTask=task) {
  validate([r]);
  if(!/^[a-f0-9-]{36}$/.test(task)||r.method!=='gh'||r.url!=='https://github.com/'+r.path+'.git'||
     typeof branchTask!=='string'||!uuid.test(branchTask)||r.ref!=='refs/heads/steer/'+branchTask+'/'+r.kind||
     r.baseRef!=='refs/heads/'+r.branch||
     !oid.test(r.after)||!oid.test(r.base)||r.before!==r.after||r.after===r.base||typeof checkActive!=='function')
    throw new DeliveryError('请核对任务分支和授权版本');
  const head=r.ref.slice('refs/heads/'.length);
  const opts={timeout:30000,maxBuffer:16384};
  const api=async args=>(await gh(['api','--hostname','github.com','repos/'+r.path+'/pulls',...args],opts)).stdout.trim();
  const list=async()=>{
    const rows=await api(['-X','GET','-f','state=all','-f','head='+r.path.split('/')[0]+':'+head,
      '--jq','.[] | [.number,.state,.draft,.head.sha,.base.sha,.head.ref,.base.ref,.head.repo.full_name,.base.repo.full_name] | @tsv']);
    if(!rows)return;
    const [number,...rest]=rows.split('\t');
    if(!/^[1-9]\d{0,14}$/.test(number)||rest.join('\t')!==['open','true',r.after,r.base,head,r.branch,r.path,r.path].join('\t'))
      throw new DeliveryError(r.path+' · 已有申请并非唯一的同版开放草稿，请核对后处理');
    return Number(number);
  };
  try {
    if(await remote(r)!==r.after||await remote({...r,ref:r.baseRef})!==r.base)throw Error();
    const existing=await list();
    if(existing)return existing;
    await checkActive();
    // 网络超时可能发生在创建成功之后。只回查，不重发。
    const created=await api(['-X','POST','-f','head='+head,'-f','base='+r.branch,'-F','draft=true',
      '-f','title=Steer '+task+' '+r.kind,'-f','body=等待人工审核。任务提交 '+r.after,'--jq','.number']).catch(()=>null);
    const number=await list();
    if(!number||created!==null&&String(number)!==created)throw Error();
    return number;
  } catch(error) {
    if(error instanceof DeliveryError||error.name==='AbortError')throw error;
    throw new DeliveryError(r.path+' · 未能核对合并申请，请检查 GitHub 分支及授权');
  }
}

async function privateTarget(scope, row, create) {
  const options={timeout:30000,maxBuffer:8192};
  try {
    if (create) await gh(['repo','create',row.path,'--private'],options);
    const {stdout}=await gh(['api','--hostname','github.com','repos/'+row.path,
      '--jq','[.full_name,.private,.permissions.push,.archived] | @tsv'],options);
    const [name,hidden,write,archived]=stdout.trim().split('\t');
    if (name?.toLowerCase()!==row.path.toLowerCase() || hidden!=='true' || write!=='true' || archived!=='false') {
      throw new Error();
    }
  } catch {
    throw new DeliveryError(row.path+' · 创建或核对私有目标失败，请检查 gh、写权限及是否已存在');
  }
}

async function refs(r,url) {
  const list=await git(r,'ls-remote','--refs',url,'refs/heads/*','refs/tags/*');
  return list ? list.split('\n').sort() : [];
}

function parseSource(value) {
  if (typeof value!=='string') throw new DeliveryError('来源无效');
  if (!value.startsWith('module:')) return {source:value};
  const match=/^module:([a-zA-Z0-9_-][a-zA-Z0-9_./-]*)[|]([^|]+)$/.exec(value);
  if (!match || /[.][.]|[/][.]|[/][/]|[/]$/.test(match[1])) throw new DeliveryError('模块目录无效');
  return {source:match[2],directory:match[1]};
}

async function stageSource(scope,row,{source,directory},root) {
  const r={...row,method:'gh',meta:mkdtempSync(join(root,'meta-')),
    dir:mkdtempSync(join(root,'files-')),url:'https://github.com/'+row.path+'.git'};
  await git(r,'init','--quiet','--template=');
  if (source) {
    let from;
    if (source.startsWith('local:')) {
      const relative=source.slice(6);
      if (windows&&relative!=='.'&&!windowsGitPath(relative) ||
          !/^(?:[.]|[a-zA-Z0-9_-][a-zA-Z0-9_./-]*)$/.test(relative) || /\.\.|\/\./.test(relative)) {
        throw new DeliveryError('本地源目录无效');
      }
      from=join(scope.baseDir,relative);
      if (realpathSync(from)!==from || realpathSync(join(from,'.git'))!==join(from,'.git')) {
        throw new DeliveryError('本地来源必须是已确认目录内的独立 Git 仓库');
      }
    } else {
      if (!repo.test(source) || /\/(?:\.|\.\.)$/.test(source)) throw new DeliveryError('GitHub 来源无效');
      from='https://github.com/'+source+'.git';
    }
    const reader=source.startsWith('local:')?{...r,localSource:true}:r;
    if (directory) {
      // 无父提交，仅目标目录树可达。固定提交时间，重试时不产生新的历史。
      const ref='refs/heads/'+row.branch;
      await git(reader,'fetch','--no-recurse-submodules','--no-tags','--depth=1',from,ref);
      const tree=await git(r,'rev-parse','--verify','FETCH_HEAD:'+directory);
      if (!oid.test(tree) || await git(r,'cat-file','-t',tree)!=='tree') {
        throw new DeliveryError('请选择有效的模块目录');
      }
      r.commitDate=await git(r,'show','-s','--format=%cI','FETCH_HEAD');
      const commit=await git(r,'commit-tree',tree,'-m','导入项目模块');
      await git(r,'update-ref',ref,commit);
    } else {
      await git(reader,'fetch','--no-recurse-submodules','--no-tags',from,
        'refs/heads/*:refs/heads/*','refs/tags/*:refs/tags/*');
    }
    // 在任何外发之前检查全部分支和标签，疑似密钥、私有配置需人工处理。
    const secret='(BEGIN [A-Z ]*PRIVATE KEY|gh[pousr]_[a-zA-Z0-9]{20,}|AKIA[A-Z0-9]{16}|(password|secret|api[_-]?key)[[:space:]]*[:=][[:space:]]*[^ $<{]{8,})';
    if (await git(r,'log','--all','-i','-G'+secret,'--format=%H','-1') ||
        await git(r,'log','--all','--format=%H','-1','--',':(glob)**/.env',':(glob)**/*.pem',':(glob)**/id_rsa')) {
      throw new DeliveryError(row.path+' · 历史可能含敏感数据，停止迁移');
    }
  } else {
    if (row.kind!=='docs') throw new DeliveryError('缺少代码来源');
    await git(r,'symbolic-ref','HEAD','refs/heads/'+row.branch);
    await git(r,'commit','--quiet','--allow-empty','-m','初始化项目文档');
  }
  const head=await git(r,'rev-parse','--verify','refs/heads/'+row.branch+'^{commit}');
  const lines=await git(r,'for-each-ref','--format=%(objectname)%09%(refname)','refs/heads','refs/tags');
  r.expected=lines.split('\n').sort();
  if (!oid.test(head) || r.expected.some(x=>!/^([a-f0-9]{40})\trefs\/(heads|tags)\//.test(x))) {
    throw new DeliveryError('分支或标签异常');
  }
  r.head=head;
  return r;
}

export async function prepareMigration(scope,job) {
  const {input}=scope;
  if (!input.migration || input.githubDelivery) return;
  const {repositories:rows,migration:{sources,reuse},config:{key}}=input;
  validate(rows);
  const destinations=new Set(rows.map(r=>r.path.toLowerCase()));
  if (!Array.isArray(sources) || sources.length!==rows.length || destinations.size!==rows.length ||
      sources.some(s=>destinations.has(parseSource(s).source.toLowerCase())) ||
      !['code','docs'].every(k=>rows.some(r=>r.kind===k)) || typeof reuse!=='boolean') {
    throw new DeliveryError('迁移源与目标不匹配');
  }
  const protectedStep=[40,41,42,43].includes(key);
  if (protectedStep && (input.authorizedAction!==true || !input.authorization?.trim()
       || input.migrationEvent!==scope.event || !/^[1-9]\d{0,18}$/.test(scope.event))) {
    throw new DeliveryError('本轮迁移未经确认');
  }
  const account=await githubAccount(scope.home);
  if (!account || account.method!=='gh') throw new DeliveryError('迁移需要在 Worker 配置 GitHub CLI');
  scope.githubLogin=account.login;
  const root=mkdtempSync(join(scope.cwd,'migration-'));
  scope.cwd=join(root,'workspace');
  mkdirSync(scope.cwd,{mode:0o700});
  const actions=[];
  const staged=[];
  for (const [i,row] of rows.entries()) {
    if (protectedStep && row.kind!==([40,42].includes(key)?'code':'docs')) continue;
    if (key===40 || key===41) {
      await privateTarget(scope,row,!reuse);
      actions.push({target:row.path,private:true});
      continue;
    }
    if (protectedStep) await privateTarget(scope,row,false);
    const r=await stageSource(scope,row,parseSource(sources[i]),root);
    if (!protectedStep) {
      const dir=join(scope.cwd,row.kind,row.path);
      mkdirSync(dir,{recursive:true,mode:0o700});
      await git({...r,dir},'read-tree',r.head);
      await git({...r,dir},'checkout-index','--all');
    } else {
      const existing=await refs(r,r.url);
      if (existing.length && !(reuse && !sources[i] && existing.some(x=>x.endsWith('\trefs/heads/'+row.branch)))
          && existing.join('\n')!==r.expected.join('\n')) {
        throw new DeliveryError(row.path+' · 目标已有不同历史，未覆盖');
      }
      if (!existing.length) staged.push(r);
      else if (!sources[i]) r.expected=existing;
    }
    actions.push({target:r.path,refs:r.expected.length,digest:sha(r.expected.join('\n'))});
  }
  for (const r of staged) {
    // 空租约仅允许创建缺失引用。服务端拒绝并发写入时整仓终止，不覆盖任何远端引用。
    const names=r.expected.map(line=>line.split('\t')[1]);
    await git(r,'push','--atomic',...names.map(n=>'--force-with-lease='+n+':'),r.url,...names.map(n=>n+':'+n));
    if ((await refs(r,r.url)).join('\n')!==r.expected.join('\n')) {
      throw new DeliveryError(r.path+' · 远端引用核对失败');
    }
  }
  scope.migration={key,event:scope.event,repositories:rows,actions};
  job.rule.prompt+='\nGit 由 Worker 完成，禁止自行操作远端。只核对本步结果并在根目录提交报告。'+JSON.stringify(actions);
}

// 使用可信 Git 元数据枚举未提交文件，不读取被忽略目录。
export async function changedFiles(scope){
  const names=[];
  for(const r of scope.repos||[]){
    const changes=await git(r,'ls-files','--modified','--others','--exclude-standard','-z');
    for(const item of changes.split('\0').filter(Boolean))names.push(r.prefix+'/'+item);
  }
  return names;
}
