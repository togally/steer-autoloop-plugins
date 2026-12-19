// 只读同一 GitHub 代码仓的并行任务树。绝不接收工作区给出的远端、通配拉取规则或缓存。
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {git,validate} from './development-github.mjs';

const taskRef=/^refs\/heads\/steer\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/code$/;
const oid=/^[0-9a-f]{40}$/;
const locations=['src/main/resources/steer-migration','src/main/resources/db/migration'];
const batchSize=12;

async function scan(repo,signal,meta){
  const {method,url,ref:own,branch,migrationBase}=repo;
  // 不继承检出目录、工作树、本地传输开关或原库配置。
  const bare={method,meta,path:'并行迁移核对'};
  const run=async(...args)=>{
    signal?.throwIfAborted();
    const output=await git(bare,...args);
    signal?.throwIfAborted();
    return output;
  };
  await run('init','--bare','--quiet','--template=');
  const list=await run('ls-remote','--refs',url,'refs/heads/steer/*/code');
  const heads=new Map();
  for(const line of list.split('\n').filter(Boolean)){
    const [head,ref,...rest]=line.split('\t');
    if(rest.length||!ref||!oid.test(head))throw Error();
    if(!taskRef.test(ref)||ref===own||ref==='refs/heads/'+branch)continue;
    if(heads.has(ref))throw Error();
    heads.set(ref,head);
  }
  const peers=[];
  for(const [ref,head] of heads)if(head!==migrationBase)peers.push({ref,head});
  if(!peers.length)return peers;

  // 远端列表受 git 的 1 MiB 上限约束，超限即失败。每批只拉取明确列出的分支，绝不截断。
  const target=i=>'refs/steer-check/'+i;
  for(let start=0;start<peers.length;start+=batchSize){
    const specs=peers.slice(start,start+batchSize).map(({ref},i)=>ref+':'+target(start+i));
    await run('fetch','--depth=1','--no-tags','--no-recurse-submodules','--filter=blob:none',
      '--no-write-fetch-head',url,...specs);
  }
  // 同一提交也要逐个核对远端分支。全部批次通过后才读取目录树。
  const tips=await run('for-each-ref','--format=%(refname)%09%(objectname)%09%(objecttype)','refs/steer-check/');
  const expected=new Set(peers.map(({head},i)=>target(i)+'\t'+head+'\tcommit'));
  for(const line of tips.split('\n'))if(!expected.delete(line))throw Error();
  if(expected.size)throw Error();

  const trees=new Map();
  const result=[];
  for(const {ref,head} of peers){
    if(!trees.has(head)){
      const paths=await run('ls-tree','-rz','--name-only',head,'--',...locations);
      const files=paths.split('\0').filter(path=>path.endsWith('.sql'));
      if(files.some(path=>!locations.some(dir=>path.startsWith(dir+'/'))||
          /[\u0000-\u001f\u007f\ufffd\\]|(?:^|\/)\.{1,2}(?:\/|$)/.test(path)))throw Error();
      trees.set(head,files);
    }
    result.push({ref,head,files:[...trees.get(head)]});
  }
  return result;
}

export async function migrationPeers(repo,signal){
  try{
    signal?.throwIfAborted();
    validate([repo]);
    const {kind,method,url,path,ref,branch,migrationBase}=repo;
    if(kind!=='code'||repo.localSource||!['gh','ssh'].includes(method)||
        url!==(method==='ssh'?'git@github.com:':'https://github.com/')+path+'.git'||
        typeof ref!=='string'||!taskRef.test(ref)||ref==='refs/heads/'+branch||
        typeof migrationBase!=='string'||!oid.test(migrationBase))throw Error();
    const meta=mkdtempSync(join(tmpdir(),'steer-peers-'));
    try{return await scan(repo,signal,meta);}
    finally{rmSync(meta,{recursive:true,force:true});}
  }catch{
    signal?.throwIfAborted();
    throw Error('并行任务迁移清单未核实，请核对仓库、分支数量和远端版本');
  }
}
