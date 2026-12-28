// 平台只传仓库标识和不含凭据的规范克隆地址。重新构造两个允许的目标，绝不直接执行下发的 URL。
const codeup='codeup.aliyun.com',github='github.com';
const githubPath=/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i;
const codeupSegment=/^[a-z0-9_][a-z0-9_.-]*$/i;
const invalid=()=>{throw Error('请核对仓库、开发分支和无凭据的 GitHub 或 Codeup 地址');};

export function validBranch(branch){
  return typeof branch==='string'&&/^[a-z0-9][a-z0-9_./-]{0,126}$/i.test(branch)&&
    !/\.\.|\/\.|\/\/|[./]$|\.lock(?:\/|$)|^HEAD$/i.test(branch);
}

// 仅用于允许写入的任务。只读核对和检出可以查看 main。
export function validDevelopmentBranch(branch){
  return validBranch(branch)&&!/^(?:main$|master$|refs\/|steer\/task-)/i.test(branch)&&
    branch.split('/').every(part=>/^[a-z0-9_]/i.test(part)&&!part.endsWith('.'));
}

export function remoteFor(repository,cloneUrl,method='gh'){
  if(!['manager','gh','ssh'].includes(method))throw Error('不支持的 Git 登录方式');
  if(typeof repository!=='string'||repository.length>240||/\.\.|\.git$|\.$/i.test(repository))invalid();
  const isCodeup=repository.startsWith(codeup+'/');
  const host=isCodeup?codeup:github;
  const path=isCodeup?repository.slice(codeup.length+1):repository;
  if(isCodeup){
    const parts=path.split('/');
    if(!cloneUrl||parts.length<2||parts.some(p=>!codeupSegment.test(p)||/\.(?:git)?$/i.test(p)))invalid();
  }else if(!githubPath.test(path)||path.split('/')[0].includes('--'))invalid();
  const https='https://'+host+'/'+path+'.git',ssh='git@'+host+':'+path+'.git';
  if(cloneUrl!==undefined&&(typeof cloneUrl!=='string'||cloneUrl.length>240||
      (cloneUrl!==https&&cloneUrl!==ssh)))invalid();
  if(method==='ssh'&&cloneUrl!==ssh)throw Error('SSH 登录方式要求项目已登记 SSH 地址');
  // method 是本机授权的 GitHub HTTPS 助手。SSH 和 Codeup 绝不能借用 GitHub CLI。
  return {host,remote:cloneUrl??https,method:cloneUrl===ssh?'ssh':isCodeup?'manager':method};
}

// 仅供本机只读检查和独立验证。按原文解析，避免 URI 解析器折叠路径或解码转义字符。
export function parseRemote(value){
  if(typeof value!=='string'||value.length>240)invalid();
  const m=/^(?:(https:\/\/)(github\.com|codeup\.aliyun\.com)(?::443)?\/|ssh:\/\/git@(github\.com|codeup\.aliyun\.com)(?::22)?\/|git@(github\.com|codeup\.aliyun\.com):)([a-z0-9_./-]+?)(?:\.git)?\/?$/i.exec(value);
  if(!m)invalid();
  const host=(m[2]||m[3]||m[4]).toLowerCase(),path=m[5];
  const repository=host===github?path:host+'/'+path;
  const cloneUrl=(m[1]?'https://'+host+'/':'git@'+host+':')+path+'.git';
  remoteFor(repository,cloneUrl);
  return {repository,cloneUrl};
}

// 下发资料会被保存在原单并进入主岗上下文，必须先拒绝伪造地址、账号、私钥等附加字段。
export function validateRepositories(rows){
  if(!Array.isArray(rows)||rows.length>32)invalid();
  const names=new Set();
  for(const r of rows){
    if(!['code','docs'].includes(r?.kind)||!validBranch(r.branch)||
        Object.keys(r).some(k=>!['kind','path','branch','cloneUrl'].includes(k)))invalid();
    remoteFor(r.path,r.cloneUrl);
    const key=r.kind+':'+r.path.toLowerCase();
    if(names.has(key))invalid();
    names.add(key);
  }
}

// 只从错误中分类，不回传远端输出、账号、凭据、主机指纹或本机路径。
export function connectionHint(method,error){
  const detail=String(error?.stderr??'');
  if(error?.killed||/timed out|could not resolve|failed to connect|connection refused/i.test(detail))
    return 'Git 连接失败，请核对 Worker 的网络和域名解析';
  if(method==='ssh'&&/host key verification failed|host identification has changed/i.test(detail))
    return 'SSH 主机校验失败，请先在 Worker 上核对平台公布的主机指纹';
  if(method==='manager'&&/could not read (?:username|password)|terminal prompts disabled|cannot prompt/i.test(detail))
    return 'HTTPS 缺少可用的非交互凭据，请在 Worker 的系统账号下登录 Git Credential Manager';
  if(method!=='ssh'&&/SSL certificate|certificate verify failed/i.test(detail))
    return 'HTTPS 证书校验失败，请核对系统时间和受信任证书';

  if(method==='ssh')return 'SSH 连接失败，请核对已信任的主机、公钥、私钥或代理和仓库读取权限';
  const helper=method==='manager'?'Git Credential Manager':'GitHub CLI';
  return 'HTTPS 连接失败，请核对本机 '+helper+' 登录和仓库读取权限';
}
