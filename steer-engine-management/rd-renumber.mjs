// 只对运维逐件确认未投产、任务分支独有且恰好撞号的 Flyway SQL 开放原文换号。
// 核准记录位于沙箱之外，绑定仓库、基准、任务头和完整内容。提示词本身没有授权效力。
import {permittedPeer} from './rd-migrations.mjs';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {git,DeliveryError} from './development-github.mjs';

const approvals=new WeakMap();
const sql=/^(src\/main\/resources\/(?:steer-migration|db\/migration)\/)V([1-9]\d{0,8})(__[a-zA-Z0-9_-]{1,160}\.sql)$/;
const invalid=()=>{throw new DeliveryError('迁移换号与节点核准或实测证据不一致，未推送');};

export async function renumberGuide(scope,repo){
  const i=scope.input;
  const branchTask=i.branchPolicy?.continuations?.[scope.repos?.indexOf(repo)]?.branchTask??i.branchPolicy?.branchTask??scope.task;
  if(!scope.home||!scope.draftWorker||!i.githubDelivery||!i.handoff||i.authorizedAction!==false||
     (i.config.stepType||i.config.type)!=='rd.develop'||![8,13].includes(i.config.key)||i.deliveryOnly||
     i.migration||i.analysis||i.alignment||i.kickoff||i.documentationDelivery||i.repair||repo.kind!=='code'||
     !/^[a-f0-9-]{36}$/.test(scope.task)||repo.ref!=='refs/heads/steer/'+branchTask+'/code'||
     repo.before!==repo.remote||!repo.migrationFiles||repo.before===repo.migrationBase)return '';
  const path=join(scope.home,'steer-node','unreleased-migrations',scope.task+'.json');
  const info=await lstat(path).catch(()=>null);
  if(!info||!info.isFile()||info.nlink!==1||info.size>2048||info.uid!==process.getuid()||
     (info.mode&0o077)||await realpath(path)!==path)return '';
  let p;
  try{p=JSON.parse(await readFile(path,'utf8'));}catch{return '';}
  if(p?.task!==scope.task||p.repo!==repo.path||p.branch!==repo.branch||p.head!==repo.before||
     p.base!==repo.migrationBase||p.unapplied!==true||!Number.isSafeInteger(p.until)||p.until<=Date.now()||
     p.until>Date.now()+86400000||typeof p.from!=='string'||typeof p.to!=='string'||typeof p.blob!=='string'||
     !/^[a-f0-9]{40}$/.test(p.blob))return '';
  const old=sql.exec(p.from),next=sql.exec(p.to);
  if(!old||!next||old[1]!==next[1]||old[3]!==next[3]||+old[2]>=+next[2])return '';
  const versions=repo.migrationFiles.filter(f=>f.startsWith(old[1]))
    .map(f=>/^V(\d+)(?:[._]\d+)*__/.exec(f.slice(old[1].length))).filter(Boolean).map(m=>Number(m[1]));
  if(versions.some(n=>n>=+next[2])||repo.migrationFiles.includes(p.from))return '';
  if(p.peerHead!=null||p.peerRef!=null){
    if(!permittedPeer(repo,p,old[1],old[2],next[2]))return '';
  }else if(!versions.includes(+old[2]))return '';
  const listed=await git(repo,'ls-tree','-z',repo.before,'--',p.from,p.to);
  if(listed!=='100644 blob '+p.blob+'\t'+p.from+'\0')return '';
  const origin=await git(repo,'log','-1','--format=%s',repo.before,'--',p.from);
  if(!origin.startsWith('Steer '+scope.task+' code step '))return '';
  approvals.set(repo,{...p,verified:false});
  return '节点已核准此任务分支未投产脚本的唯一原文换号。仅可将 '+p.from+' 原样移动到 '+p.to+
    '，更新关联测试和引用，执行隔离 Java 验收。清单须含新路径，不得修改脚本字节、删除其他文件或自行提交。';
}

// 仅在清单包含完全相同的新文件时，才从受测文件集合去掉旧路径。不能豁免任何其它差异。
export function renamedInputs(repo,expected,files){
  const p=approvals.get(repo);
  const prefix=repo.prefix+'/';
  if(!p||p.until<=Date.now()||expected.has(p.to)||!expected.has(p.from)||
    files.some(f=>f.name===prefix+p.from)||!files.some(f=>f.name===prefix+p.to&&f.sha256===expected.get(p.from)))return;
  expected.delete(p.from);
}

export function verifiedRenumber(repo,valid){
  const p=approvals.get(repo);
  if(p)p.verified=valid;
}

// 在 Git 索引中提交同内容改名，不直接移动工作区文件，保留原提交。不接收任意删除清单。
export async function stageRenumber(repo,files){
  const p=approvals.get(repo);
  if(!p)return;
  if(!p.verified||p.until<=Date.now()||p.head!==repo.before||p.base!==repo.migrationBase||
    !files.some(f=>f.name===repo.prefix+'/'+p.to)||files.some(f=>f.name===repo.prefix+'/'+p.from))invalid();
  for(const name of [p.from,p.to]){
    if(await git(repo,'ls-files','--stage','-z','--',name)!=='100644 '+p.blob+' 0\t'+name+'\0')invalid();
  }
  try{await lstat(join(repo.dir,p.from));invalid();}catch(e){if(e.code!=='ENOENT')invalid();}
  await git(repo,'update-index','--force-remove','--',p.from);
}
