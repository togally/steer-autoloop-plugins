// 仅由本机授权入口在复核任务、候选与测试版本后调用。导入和执行本模块本身均不触发交付。
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {lstatSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';
import {tmpdir} from 'node:os';
import {gh,gitCommand} from '../github-account.mjs';
import {remoteFor,validDevelopmentBranch} from './existing-remote.mjs';
import {load,uuid} from './files.mjs';

const run=promisify(execFile);
const oid=value=>typeof value==='string'&&/^[a-f0-9]{40}$/.test(value)&&!/^0+$/.test(value);
const check=(ok,reason)=>{if(!ok)throw Error(reason);};

// Windows 可只交付已固定的分支，由具备 gh 的授权节点独立核实后再建申请。
export async function stageCandidate(options){
  return transfer(options,false);
}

export async function deliverPullRequest(options){
  return transfer(options,true);
}

async function transfer({repository,cloneUrl,branch,base,head,gitDir,taskId,signal,method:login='gh'},create){
  const {host,method,remote}=remoteFor(repository,cloneUrl,login);
  check(!create||host==='github.com','Codeup 仅支持任务分支，请在云效中单独发起合并请求');
  check(validDevelopmentBranch(branch)&&uuid(taskId)&&oid(base)&&oid(head)&&base!==head,
    '请核对仓库、开发分支、任务和提交版本');
  const cancelled=()=>check(!signal?.aborted,'交付已中止，请核对远端状态');
  cancelled();
  const source='steer/task-'+taskId+'-'+head.slice(0,12);
  const targetRef='refs/heads/'+branch,sourceRef='refs/heads/'+source;
  const pulls='repos/'+repository+'/pulls';
  const owner=repository.split('/')[0];
  let scratch;
  try{
    check(typeof gitDir==='string'&&isAbsolute(gitDir)&&realpathSync.native(gitDir)===gitDir&&
      lstatSync(gitDir).isDirectory()&&lstatSync(join(gitDir,'objects')).isDirectory(),'目录无效');
    const saved=load(join(gitDir,'steer-source.json'));
    check(saved.repository===repository&&saved.cloneUrl===cloneUrl&&saved.branch===branch&&saved.base===base&&
      (saved.method===undefined||saved.method===method),'来源不符');
    // 新的临时 Git 元数据只读取候选对象，隔绝原仓的 URL 重写、替换引用、hooks 和凭据助手。
    scratch=mkdtempSync(join(tmpdir(),'steer-pr-'));
  }catch{throw Error('请检查本机候选仓库目录和检出来源');}
  const git=async(...args)=>{
    cancelled();
    try{
      const cmd=gitCommand(args,{method,registered:true});
      const env={...cmd.env,GIT_NO_REPLACE_OBJECTS:'1'};
      if(args[0]!=='init')env.GIT_OBJECT_DIRECTORY=join(gitDir,'objects');
      const {stdout}=await run(cmd.program,cmd.args,{env,cwd:scratch,signal,windowsHide:true,
        timeout:90000,maxBuffer:1024*1024});
      cancelled();
      return stdout.trimEnd();
    }catch{
      cancelled();
      throw Error('无法核对 Git '+args[0]+' 结果，请检查版本、网络和仓库权限');
    }
  };
  const api=async(method,path,...args)=>{
    cancelled();
    try{
      const {stdout}=await gh(['api','--hostname','github.com','--method',method,path,...args],
        {timeout:30000,maxBuffer:1024*1024,signal});
      cancelled();
      return JSON.parse(stdout);
    }catch{
      cancelled();
      throw Error('无法核对 GitHub 合并申请，请检查网络与访问权限');
    }
  };
  const refs=async()=>{
    const text=await git('ls-remote','--refs',remote,targetRef,sourceRef);
    const rows=new Map();
    for(const line of text.split(/\r?\n/)){
      const [sha,ref,...extra]=line.split('\t');
      check(!extra.length&&oid(sha)&&[targetRef,sourceRef].includes(ref)&&!rows.has(ref),'远端分支回执异常');
      rows.set(ref,sha);
    }
    check(rows.get(targetRef)===base,'远端基准已变化，请重新核对');
    check(!rows.has(sourceRef)||rows.get(sourceRef)===head,'任务分支已变化，请保留现场核对');
    return rows.has(sourceRef);
  };
  const verify=(pr,number=pr?.number)=>{
    check(Number.isSafeInteger(number)&&number>0,'合并申请编号不符');
    const url='https://github.com/'+repository+'/pull/'+number;
    check(pr?.number===number&&pr.html_url===url&&
      pr.state==='open'&&pr.merged!==true&&pr.merged_at==null&&
      pr.head?.repo?.full_name===repository&&pr.head.ref===source&&pr.head.sha===head&&
      pr.base?.repo?.full_name===repository&&pr.base.ref===branch&&pr.base.sha===base,
      '合并申请的状态、地址、仓库或版本不符，请人工核对');
    return {url,number,head,branch:source};
  };
  const find=async()=>{
    // 包含已关闭和已合并记录，不按基准过滤，以免在原申请改投其他分支后再次创建。
    const rows=await api('GET',pulls,'-f','state=all','-f','head='+owner+':'+source,'-f','per_page=2');
    check(Array.isArray(rows)&&rows.length<=1,'任务分支的合并申请不唯一，请人工核对');
    return rows.length?verify(rows[0]):null;
  };
  try{
    await git('init','--bare','--template=','--object-format=sha1','.');
    // 检出时只取一层历史。标明已核对的基准边界，不向上遍历未下载的祖先。
    try{writeFileSync(join(scratch,'shallow'),base+'\n',{flag:'wx',mode:0o600});}
    catch{throw Error('无法准备临时基准记录');}
    check(await git('show','-s','--format=%H %P',head,'--')===head+' '+base,
      '候选必须是基准的直接子提交且只有一个父提交');
    const pushed=await refs();
    let pr=create?await find():null;
    check(!pr||pushed,'原申请的任务分支已不存在，请人工核对');
    if(!pushed){
      // 发送失败也只回读，禁止自动重推或覆盖已存在的分支。
      try{await git('push','--no-follow-tags','--recurse-submodules=no',remote,head+':'+sourceRef);}
      catch{cancelled();}
      check(await refs(),'任务分支未确认推送，请检查远端状态');
      if(create)pr=await find();
    }
    if(!create)return {branch:source,head};
    if(!pr){
      check(await refs(),'任务分支已不存在，请核对远端状态');
      cancelled();
      // 先留独占意图。即便 POST 超时、列表暂未同步或进程重启，也不能再次写入同一申请。
      try{
        writeFileSync(join(gitDir,'steer-pr-'+taskId+'-'+head+'.json'),JSON.stringify({repository,branch,base,head}),
          {mode:0o600,flag:'wx',flush:true});
      }catch{throw Error('交付记录不可写或已提交过申请，请核对 GitHub 后再继续');}
      let created;
      try{
        created=await api('POST',pulls,'-f','head='+source,'-f','base='+branch,
          '-f','title=Steer '+taskId,'-f','body=待审核提交 '+head+'，基准 '+base+'。');
      }catch{cancelled();}
      pr=await find();
      check(pr,'尚未核实合并申请，已保留提交记录，请稍后回查');
      if(created!==undefined)verify(created,pr.number);
    }
    const result=verify(await api('GET',pulls+'/'+pr.number),pr.number);
    check(await refs(),'任务分支已不存在，请核对远端状态');
    return result;
  }finally{
    try{rmSync(scratch,{recursive:true,force:true,maxRetries:3});}catch{throw Error('临时 Git 目录清理失败，请核对交付结果');}
  }
}
