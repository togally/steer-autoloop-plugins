import {DeliveryError,git} from './development-github.mjs';
import {frontendRecheckAllowed,implementationFile} from './development-preflight.mjs';

function invalid(){throw new DeliveryError('原版复验与本任务同岗实现记录不符，须重新核对实际改动');}

// 原始实现可包含一次已验收的主线合并，以第一父为准。之后每次只能有一个父且必须逐个相接。
// 每个中间版本单独比较，不能靠后一笔撤销前一笔，或用重命名、链接规避文件交集检查。
async function changedPaths(repo,record,task,previous){
  const raw=await git(repo,'cat-file','commit',record.head);
  const split=raw.indexOf('\n\n');
  const parents=raw.slice(0,split).split('\n').filter(line=>line.startsWith('parent ')).map(s=>s.slice(7));
  if(split<0||raw.slice(split+2)!=='Steer '+task+' code step '+(record.step+1)+' event '+record.event||
      !parents.length||parents.length>2||parents.some(id=>!/^[a-f0-9]{40}$/.test(id))||
      previous&&(parents.length!==1||parents[0]!==previous))invalid();
  const changes=(await git(repo,'diff-tree','-r','-z','--raw','--no-ext-diff','--no-textconv','--no-commit-id',
    '--no-renames','--no-abbrev',parents[0],record.head)).split('\0');
  if(changes.pop()!==''||!changes.length||changes.length%2)invalid();
  const paths=new Set();
  let implemented=false;
  for(let n=0;n<changes.length;n+=2){
    const path=changes[n+1];
    const match=/^:(000000|100644|100755) (100644|100755) [0-9a-f]{40} [0-9a-f]{40} ([AM])$/.exec(changes[n]);
    if(!match||(match[3]==='A'?match[1]!=='000000':match[1]!==match[2])||!path||/[\ufffd\r\n]/.test(path))invalid();
    if(implementationFile(path))implemented=true;
    paths.add(path.normalize('NFC').toLowerCase());
  }
  if(!implemented)invalid();
  return paths;
}

// 原版复验不是一次新的代码实现。平台签发的原始提交必须属于本任务同一岗位，
// 经过真实索引核对后所有仓库都须保持本轮起点，随后仍走完整的逐仓远端回读。
export async function checkFrontendRecheck(scope,github){
  const {input,repos}=scope;
  const a=input.frontendRecheck;
  if(!frontendRecheckAllowed(input)||scope.task!==input.task||a.event===scope.event||
      repos.length!==input.repositories.length||repos.some((r,n)=>r.tree||r.remote!==r.before||
        r.before!==input.branchPolicy.heads[n][1]||github[n][0]!==r.before||github[n][1]!==r.before))
    throw new DeliveryError('原版复验必须在原任务全部冻结版本上进行，不能修改仓库');
  const repo=repos[a.repository];
  const chain=[{event:a.event,head:a.head,step:input.step},...(a.successors||[])];
  let original;
  for(const [index,record] of chain.entries()){
    if(record.event===scope.event)invalid();
    const paths=await changedPaths(repo,record,scope.task,chain[index-1]?.head);
    if(!index)original=paths;
    else if([...paths].some(path=>original.has(path)))invalid();
  }
  for(const r of repos){
    if(await git(r,'ls-files','--others','-z'))
      throw new DeliveryError('原版复验仓库中有额外文件，请在工作区根的独立副本内运行测试');
  }
}
