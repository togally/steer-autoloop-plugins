// 凭据只在 Worker 受信进程使用。按本机账号分区、项目、类别、地址和分支分别授权读取。
import {existsSync,lstatSync,realpathSync,renameSync,mkdtempSync,rmSync,readdirSync} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {trustedPath} from '../private-path.mjs';
import {dir,hash,load,sourceManifest,store,uuid} from './files.mjs';
import {checkRemote} from './check-remote.mjs';
import {checkoutBase} from './existing-git.mjs';
import {remoteFor,validateRepositories} from './existing-remote.mjs';

function check(ok,message='请核对本机任务和项目仓库授权'){
  if(!ok)throw Error(message);
}
function trusted(path){
  const stat=lstatSync(path);
  check(realpathSync.native(path)===path&&trustedPath(path,stat));
}
function sources(home,task){
  const {repositories,projectId}=task.assignment??{};
  check(task.scope==='formal'&&uuid(task.id)&&uuid(projectId));
  validateRepositories(repositories);
  return repositories.map(({kind,path:repository,branch,cloneUrl})=>{
    const {remote}=remoteFor(repository,cloneUrl);
    const key=hash(JSON.stringify([projectId,kind,remote,branch]));
    return {repository,cloneUrl,remote,kind,branch,key,file:join(home,'source-'+key+'.json')};
  });
}

// CLI 从已落盘的真实任务取地址，禁止在参数中传入 URL、命令、密钥或路径别名。
export function configureSource(action,file,number,login='gh'){
  const root=dirname(file),tasks=dirname(root),home=dirname(tasks);
  check(basename(file)==='task.json'&&basename(tasks)==='tasks'&&uuid(basename(root)));
  for(const path of [home,tasks,root,file])trusted(path);
  const task=load(file);
  check(task.id===basename(root));
  const rows=sources(home,task);
  if(action==='list')return rows.map((r,i)=>[i+1,r.kind,r.remote,r.branch].join(' ')).join('\n');
  check(['allow','revoke'].includes(action)&&/^[1-9][0-9]?$/.test(number)&&['gh','manager'].includes(login));
  const row=rows[Number(number)-1];
  check(row);
  const {method}=remoteFor(row.repository,row.cloneUrl,login);
  store(row.file,{key:row.key,method,enabled:action==='allow'});
  return (action==='allow'?'已允许本机读取 ':'已撤销后续读取 ')+row.remote+' '+row.branch;
}

// 受限对话只复核已有副本，不借用户回复再次联网或预取未授权仓库。
export function verifySources(home,task,cwd,leadAccess){
  const folder=join(cwd,'.sources'),snapshots=task.sourceSnapshots??[];
  if(!existsSync(folder)&&!snapshots.length)return;
  const why='本机项目读取授权或参考源码已变化，请核对后继续';
  check(leadAccess===true&&realpathSync.native(folder)===folder,why);
  const names=readdirSync(folder);
  check(names.length===snapshots.length,why);
  const rows=sources(home,task);
  for(const name of names){
    const row=rows.find(r=>name==='repo-'+r.key.slice(0,16));
    check(row&&existsSync(row.file),why);
    trusted(row.file);
    const grant=load(row.file);
    check(grant.enabled===true&&grant.key===row.key,why);
    const receipt=load(join(dirname(cwd),name+'.json'));
    check(receipt.key===row.key&&snapshots.some(s=>s.folder==='.sources/'+name&&s.base===receipt.base)&&
      receipt.digest===hash(JSON.stringify(sourceManifest(join(folder,name)))),why);
  }
}

// 正式主岗只拿到工作副本。先在任务私有目录完整检出，再整体移入工作区，不在模型目录执行 Git。
export async function prepareSources(home,{task,cwd,leadAccess,signal,save},tools={checkRemote,checkoutBase}){
  if(leadAccess!==true||task.scope!=='formal'||!task.assignment?.repositories?.length)return;
  const root=join(home,'tasks',task.id);
  check(uuid(task.id)&&cwd===join(root,'work')&&realpathSync.native(cwd)===cwd);
  const rows=sources(home,task);
  // 立项与执行共用只读来源清单，永远不接受下行指定的本机目录。
  task.sourceSnapshots=[];
  for(const row of rows){
    signal.throwIfAborted();
    if(!existsSync(row.file))continue;
    trusted(row.file);
    const grant=load(row.file);
    check(grant.key===row.key);
    if(grant.enabled!==true)continue;
    const {repository,cloneUrl,branch,key,remote}=row;
    const {method}=remoteFor(repository,cloneUrl,grant.method);
    check(method===grant.method);
    const name='repo-'+key.slice(0,16);
    const folder=dir(join(cwd,'.sources')),target=join(folder,name),receipt=join(root,name+'.json');
    const record=base=>task.sourceSnapshots.push({repository,branch,kind:row.kind,base,folder:'.sources/'+name});
    if(existsSync(receipt)){
      const prior=load(receipt);
      check(prior.key===key&&existsSync(target)&&prior.digest===hash(JSON.stringify(sourceManifest(target))),
        '参考源码已变化，请核对本单工作区');
      record(prior.base);
      continue;
    }
    check(!existsSync(target),'本单参考目录已存在，不能覆盖');
    task.phase='读取已授权的项目源码';
    save?.();
    const {sha}=await tools.checkRemote(remote,branch,method,signal);
    const temp=mkdtempSync(join(root,'source-tmp-'));
    try{
      const destination=join(temp,'files');
      const {base}=await tools.checkoutBase({repository,cloneUrl,branch,base:sha,method,signal,
        referenceOnly:true,gitDir:join(temp,'data.git'),destination});
      signal.throwIfAborted();
      check(base===sha&&realpathSync.native(folder)===folder&&!existsSync(target));
      const digest=hash(JSON.stringify(sourceManifest(destination)));
      trusted(row.file);
      const current=load(row.file);
      check(current.enabled===true&&current.method===method&&current.key===key,'本机项目读取授权已变化');
      renameSync(destination,target);
      store(receipt,{key,base,digest});
      record(base);
      task.messages.push({role:'lead',at:new Date().toISOString(),
        text:'已读取 '+repository+' '+branch+' @ '+base.slice(0,12)+'，参考目录 .sources/'+name+'。'});
      save?.();
    }finally{
      rmSync(temp,{recursive:true,force:true,maxRetries:3});
    }
  }
}

if(process.argv[1]&&resolve(process.argv[1])===import.meta.filename){
  try{
    const [action,file,number,method,...extra]=process.argv.slice(2);
    check(file&&!extra.length);
    console.log(configureSource(action,resolve(file),number,method));
  }catch{
    console.error('请使用本机私有的正式任务文件及有效仓库序号，命令为 list、allow 或 revoke');
    process.exitCode=1;
  }
}
