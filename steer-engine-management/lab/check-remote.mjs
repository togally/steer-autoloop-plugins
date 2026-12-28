// Worker 本机手动执行。只读远端引用，不读取仓库配置，不持久化凭据或接触任务工作区。
import {execFile} from 'node:child_process';
import {mkdtempSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {promisify} from 'node:util';
import {gitCommand} from '../github-account.mjs';
import {connectionHint,parseRemote,remoteFor,validBranch} from './existing-remote.mjs';

const run=promisify(execFile);
export async function checkRemote(value,branch,login='gh',signal){
  signal?.throwIfAborted();
  const id=typeof value==='string'&&value.includes(':')?parseRemote(value):{repository:value};
  const {host,remote,method}=remoteFor(id.repository,id.cloneUrl,login);
  if(branch!==undefined&&!validBranch(branch))throw Error('请核对分支名称');
  const ref=branch?'refs/heads/'+branch:'HEAD';
  const cmd=gitCommand(['ls-remote','--exit-code',remote,ref],{method,registered:true});
  const cwd=mkdtempSync(join(tmpdir(),'steer-git-check-'));
  try{
    const {stdout}=await run(cmd.program,cmd.args,{cwd,signal,windowsHide:true,timeout:30000,maxBuffer:16384,
      env:{...cmd.env,GIT_CEILING_DIRECTORIES:dirname(cwd)}});
    signal?.throwIfAborted();
    const [sha,actual,...extra]=stdout.trimEnd().split('\t');
    if(actual!==ref||extra.length||!(/^[0-9a-f]{40}$/.test(sha))||/^0+$/.test(sha))throw Error();
    return {host,protocol:method==='ssh'?'SSH':'HTTPS',ref,sha};
  }catch(e){
    signal?.throwIfAborted();
    if(e.code===2)throw Error('仓库中未找到该分支，请核对分支名称或检查仓库是否为空');
    throw Error(connectionHint(method,e));
  }finally{rmdirSync(cwd);}
}

if(process.argv[1]&&resolve(process.argv[1])===import.meta.filename){
  try{
    const args=process.argv.slice(2);
    if(args.length<1||args.length>3)throw Error();
    const {host,protocol,ref,sha}=await checkRemote(...args);
    console.log(host+' '+protocol+' 可读取 '+ref+' '+sha+'，未测试写权限');
  }catch(e){
    // 不回显底层 Git、OpenSSH、系统调用或原始参数。
    console.error(/^[\p{L} ，、]{1,100}$/u.test(e.message)?e.message:'请核对地址、分支和 Worker 本机 Git 环境');
    process.exitCode=1;
  }
}
