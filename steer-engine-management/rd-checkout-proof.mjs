// 需求分析只读核对原 PR。目标文字只能选已登记的仓库与正整数编号，不能指定地址、引用或检出目录。
import {execFile} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {githubEnvironment,sshOptions} from './github-account.mjs';
import {validate} from './development-github.mjs';

const run=promisify(execFile);
const sha=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);
const reference=/(?<![a-z0-9_.@/:%?&=#-])((?:[a-z0-9-]{1,39}\/)?[a-z0-9_.-]{1,100})[ \t]*#([1-9]\d{0,9})(?![a-z0-9_./#-])/gi;
const query='query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){'+
  'nameWithOwner ref(qualifiedName:"refs/heads/develop"){target{oid}} '+
  'pullRequest(number:$number){number state merged baseRefName mergeCommit{oid}}}}';

function targets({input,repos,githubLogin}){
  const config=input.config;
  if(input.githubDelivery!==true||input.step!==0||config?.key!==57||(config.stepType||config.type)!=='rd.plan'||
      input.authorizedAction!==false||input.authorization||input.analysis||input.kickoff||input.migration||
      input.alignment||input.review||input.deliveryOnly||input.codeDelivery||input.codeReview||
      input.branchPolicy?.skill!=='@role/steer-branch-management'||input.branch!=='develop'||
      typeof input.goal!=='string'||!repos?.length||repos.length!==input.repositories?.length||
      typeof githubLogin!=='string'||!/^[a-z0-9][a-z0-9-]{0,38}$/i.test(githubLogin))return [];
  try{validate(input.repositories);}catch{return [];}
  const selected=new Map();
  for(const [,name,id] of input.goal.slice(0,32768).matchAll(reference)){
    const matches=input.repositories.flatMap(({path},i)=>
      (name.includes('/')?path:path.split('/')[1]).toLowerCase()===name.toLowerCase()?[i]:[]);
    if(matches.length!==1||Number(id)>2147483647)continue;
    const i=matches[0],row=input.repositories[i],repo=repos[i];
    if(row.branch!=='develop'||repo?.path!==row.path||repo.kind!==row.kind||repo.branch!==row.branch||
        !sha(repo.before)||repo.tree||repo.localSource||!['gh','ssh'].includes(repo.method)||
        repo.url!==(repo.method==='ssh'?'git@github.com:':'https://github.com/')+row.path+'.git')continue;
    selected.set(row.path+'#'+id,{repo,number:Number(id)});
    if(selected.size===3)break;
  }
  return [...selected.values()];
}

// 同一次只读查询核对 Worker 身份、目标仓库、合并提交和 develop 当前引用，不采集标题、正文或评论。
async function merged(repo,number,login,signal){
  const [owner,name]=repo.path.split('/');
  const {stdout}=await run('gh',['api','--hostname','github.com','graphql','-f','query='+query,
    '-f','owner='+owner,'-f','name='+name,'-F','number='+number],{
    env:githubEnvironment(),cwd:process.env.HOME,signal,timeout:8000,maxBuffer:16384});
  const {data,errors}=JSON.parse(stdout),repository=data?.repository,pr=repository?.pullRequest;
  const latest=repository?.ref?.target?.oid,merge=pr?.mergeCommit?.oid;
  if(errors?.length||data?.viewer?.login!==login||repository?.nameWithOwner?.toLowerCase()!==repo.path.toLowerCase()||
      pr?.number!==number||pr.state!=='MERGED'||pr.merged!==true||pr.baseRefName!=='develop'||!sha(merge)||!sha(latest))
    throw Error();
  return {latest,merge};
}

// 普通检出仅有一层历史。补取时只读原检出提交，不改变任务索引、浅克隆边界或后续提交流程。
async function includesMerge(repo,merge,signal){
  const env={...githubEnvironment(),GIT_TERMINAL_PROMPT:'0',GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_ALLOW_PROTOCOL:repo.method==='ssh'?'ssh':'https',
    GIT_SSH_COMMAND:['ssh',...sshOptions].join(' ')};
  const git=async(dir,...args)=>(await run('git',['-c','core.hooksPath=/dev/null','-c','credential.helper=',
    '-c','credential.helper=!gh auth git-credential','-c','http.followRedirects=false',...args],
    {env:{...env,GIT_DIR:dir},cwd:dir,signal,timeout:10000,maxBuffer:65536})).stdout.trim();
  if(await git(repo.meta,'rev-parse','--verify','HEAD^{commit}')!==repo.before)throw Error();
  if(repo.before===merge)return true;
  const history=async dir=>(await git(dir,'rev-list','--first-parent','--max-count=128',repo.before)).split('\n');
  if((await history(repo.meta)).includes(merge))return true;
  if(await git(repo.meta,'rev-parse','--is-shallow-repository')!=='true')return false;
  const dir=await mkdtemp(join(tmpdir(),'steer-pr-checkout-'));
  try{
    await git(dir,'init','--bare','--quiet','--template=');
    await git(dir,'fetch','--no-tags','--no-recurse-submodules','--depth=128','--filter=tree:0',repo.url,repo.before);
    return await git(dir,'rev-parse','--verify','FETCH_HEAD^{commit}')===repo.before&&(await history(dir)).includes(merge);
  }finally{await rm(dir,{recursive:true,force:true});}
}

export async function checkoutProof(scope){
  const rows=targets(scope);
  if(!rows.length)return '';
  const signal=AbortSignal.any([scope.workerSignal,AbortSignal.timeout(18000)].filter(Boolean));
  const lines=['Steer 只读版本核验（仅证明检出关系，不代表验收、测试或发布）。'];
  for(const {repo,number} of rows){
    const label=repo.path+' #'+number;
    try{
      const {latest,merge}=await merged(repo,number,scope.githubLogin,signal);
      const included=await includesMerge(repo,merge,signal);
      lines.push(label+' 已合入 develop，合入提交 '+merge+'。本轮检出 '+repo.before+
        (included?(merge===repo.before?' 与合入提交相同':' 的第一父历史包含该合入提交'):' 未能核实包含该合入提交')+
        '。核验时最新 develop 为 '+latest+'，与本轮检出'+(latest===repo.before?'一致。':'不同。'));
    }catch{
      scope.workerSignal?.throwIfAborted();
      lines.push(label+' 未能核实本轮检出与合入版本的关系，不能据此认定已包含或已是最新版本。');
    }
  }
  return lines.join('\n');
}
