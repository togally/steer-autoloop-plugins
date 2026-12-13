import {githubEnvironment,githubAccount,sshOptions} from './github-account.mjs';
// 仅可信 Worker 进程访问 GitHub。执行器只看到检出的文件，Git 元数据和凭据不在工作区内。
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdirSync, mkdtempSync, realpathSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';

const exec = promisify(execFile);
const oid = /^[0-9a-f]{40}$/;
const repo = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/;
const branch = /^[A-Za-z0-9][A-Za-z0-9_./-]{0,126}$/;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export class DeliveryError extends Error {}

function validate(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 32) throw new DeliveryError('请核对 GitHub 仓库清单');
  const seen = new Set();
  for (const r of rows) {
    const key = String(r?.kind + '/' + r?.path).toLowerCase();
    if (!['code','docs'].includes(r?.kind) || typeof r.path !== 'string' || !repo.test(r.path)
        || /\/(?:\.|\.\.)$/.test(r.path) || typeof r.branch !== 'string' || !branch.test(r.branch)
        || /\.\.|\/\.|\/\/|[./]$|\.lock(?:\/|$)/.test(r.branch) || seen.has(key)) {
      throw new DeliveryError('GitHub 仓库、用途或基准分支无效');
    }
    seen.add(key);
  }
}

// 不读取业务目录的 Git 配置，不接受替换 URL、子模块、hooks 或交互式密码。
async function git(r, ...args) {
  const env = {...githubEnvironment(), GIT_TERMINAL_PROMPT:'0',
    GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null', GIT_ALLOW_PROTOCOL:r.method==='ssh'?'ssh':'https',
    GIT_SSH_COMMAND:['ssh',...sshOptions].join(' '),
    GIT_LITERAL_PATHSPECS:args[0]==='check-ignore'?'0':'1', GIT_DIR:r.meta, GIT_WORK_TREE:r.dir, LC_ALL:'C'};
  try {
    const {stdout} = await exec('git', ['-c','core.hooksPath=/dev/null','-c','credential.helper=',
      '-c','credential.helper=!gh auth git-credential','-c','http.followRedirects=false',
      '-c','user.name=Steer Worker','-c','user.email=steer-worker@users.noreply.github.com',...args],
      {cwd:r.meta, env, timeout:90000, maxBuffer:1048576});
    return stdout.trimEnd();
  } catch (error) {
    if (args[0]==='check-ignore' && error.code===1) return false;
    throw new DeliveryError(r.path + ' · GitHub ' + args[0] + ' 失败，请核对 Worker 的 gh 登录、仓库权限和分支');
  }
}

async function remote(r) {
  const data = await git(r, 'ls-remote', '--refs', r.url, r.ref);
  if (!data) return '';
  const [hash, ref] = data.split('\t');
  if (ref !== r.ref || !oid.test(hash)) throw new DeliveryError(r.path + ' · 远端分支异常');
  return hash;
}

export async function checkout(scope) {
  const {input} = scope;
  if (!input.githubDelivery) return;
  validate(input.repositories);
  if (!/^[a-f0-9-]{36}$/.test(scope.task) || !/^[1-9]\d{0,18}$/.test(scope.event)) {
    throw new DeliveryError('任务编号无效');
  }
  const account=await githubAccount(scope.home);
  if (!account) throw new DeliveryError('请在接单 Worker 上配置 GitHub 账号或 SSH 密钥');
  scope.githubLogin=account.login;
  const root = mkdtempSync(join(scope.cwd, 'round-'));
  scope.cwd = join(root,'workspace');
  mkdirSync(scope.cwd,{mode:0o700});
  scope.repos = [];
  for (const row of input.repositories) {
    const prefix = row.kind + '/' + row.path;
    const ref = 'refs/heads/steer/' + scope.task + '/' + row.kind;
    if ('refs/heads/' + row.branch === ref) throw new DeliveryError('基准分支与任务分支冲突');
    const r = {...row, prefix, ref, method:account.method,
      url:(account.method==='ssh'?'git@github.com:':'https://github.com/')+row.path+'.git',
      dir:join(scope.cwd,prefix), meta:mkdtempSync(join(root,'git-'))};
    mkdirSync(r.dir,{recursive:true,mode:0o700});
    if (realpathSync(r.dir)!==r.dir) throw new DeliveryError('GitHub 任务目录冲突');
    await git(r,'init','--quiet','--template=');
    r.remote = await remote(r);
    await git(r,'fetch','--no-tags','--no-recurse-submodules','--depth=1', r.url,
      r.remote ? r.ref : 'refs/heads/'+row.branch);
    r.before = await git(r,'rev-parse','--verify','FETCH_HEAD^{commit}');
    if (!oid.test(r.before) || r.remote && r.before!==r.remote) throw new DeliveryError(row.path+' · 拉取期间分支已变化');
    const prior = input.previous?.find(item=>item.output)?.output;
    const expected = prior && JSON.parse(prior).github?.[scope.repos.length];
    if (expected && (expected[1]!==r.before && !r.remote || !r.remote && expected[0]!==expected[1])) {
      throw new DeliveryError(row.path+' · 上游提交或基准已变化，请核对');
    }
    if (r.remote) {
      const origin = await git(r,'log','-1','--format=%s',r.remote);
      if (!origin.startsWith('Steer '+scope.task+' '+row.kind+' ') ||
        expected && expected[1]!==r.before && !origin.includes(' step '+(input.step+1)+' event ')) throw new DeliveryError(row.path+' · 任务分支有外部提交，请核对');
    }
    await git(r,'update-ref','HEAD',r.before);
    await git(r,'read-tree',r.before);
    await git(r,'checkout-index','--all');
    scope.repos.push(r);
  }
}

export function instructions(scope) {
  if (!scope.repos) return '';
  return ['已从 GitHub 检出本任务仓库。目录对应关系如下',
    ...scope.repos.map(r => r.prefix+' · '+(r.kind==='code'?'代码':'文档')+' · '+r.branch+' · '+r.before),
    '业务代码只改 code 下对应仓库，需求、设计和测试文档只改 docs 下对应仓库。交付路径须含上述完整目录前缀。',
    '无需运行 Git 或访问凭据。只把本轮要提交的文件及准确摘要列入清单。测试等无修改步骤可在工作区根目录交付核验记录。禁止删除文件。'].join('\n');
}

// 只使用前面已核验、归档的字节。先为所有仓库制备提交，再逐个推送，不会把执行器私自暂存的内容带入。
export async function planPush(scope, files) {
  const results = [];
  if (files.some(f=>!scope.repos.some(r=>f.name.startsWith(r.prefix+'/')) &&
      !/^[^/]+[.](?:md|txt|json)$/.test(f.name))) throw new DeliveryError('请按对应仓库目录交付业务文件');
  for (const r of scope.repos) {
    for (const file of files.filter(f => f.name.startsWith(r.prefix+'/'))) {
      const name = file.name.slice(r.prefix.length+1);
      if (r.kind==='docs' && !/\.(md|txt|html|css|json|svg|png|jpe?g|webp|woff2)$/i.test(name)
          || r.kind==='code' && /\.md$/i.test(name) && scope.repos.some(repo=>repo.kind==='docs')) {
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
    if (await git(r,'diff','--name-only','-z') || await git(r,'ls-files','--others','--exclude-standard','-z')) {
      throw new DeliveryError(r.path+' · 有未列入清单的修改或删除，未推送');
    }
    const tree=await git(r,'write-tree');
    r.after=r.before;
    if (tree!==await git(r,'rev-parse',r.before+'^{tree}')) {
      r.after=await git(r,'commit-tree',tree,'-p',r.before,'-m',
        'Steer '+scope.task+' '+r.kind+' step '+(scope.input.step+1)+' event '+scope.event);
    }
    results.push([r.before,r.after]);
  }
  return results;
}

export async function publish(scope,signal) {
  const active=await githubAccount(scope.home);
  if (active?.login!==scope.githubLogin || active.method!==scope.repos[0].method) {
    throw new DeliveryError('Worker GitHub 身份已变化，请检查本机登录');
  }
  const completed=[];
  try {
    for (const r of scope.repos) {
      const tip=await remote(r);
      if (r.before!==r.after && tip===r.after) continue;
      if (tip!==r.remote) throw new DeliveryError(r.path+' · 远端有新提交，已停止推送');
      if (r.before===r.after) continue;
      signal?.throwIfAborted();
      await git(r,'push','--no-follow-tags',r.url,r.after+':'+r.ref);
      if (await remote(r)!==r.after) throw new DeliveryError(r.path+' · 推送后未能核实远端提交');
      completed.push(r.path+' '+r.after.slice(0,12));
    }
  } catch (error) {
    throw new DeliveryError((completed.length?'已推送 '+completed.join('、')+'。':'')+error.message);
  }
}
