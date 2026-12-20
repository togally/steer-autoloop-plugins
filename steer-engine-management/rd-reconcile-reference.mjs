// 冲突预览不能直接还原普通工作草稿。仅在协调器明确重试同轮、节点仍持有合并许可时，
// 从受信归档复制已检查的文本到只读交接区。原工作区、旧结论和实测回执均不参与重试。
import {lstat,realpath,readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {permitted,fileIssue} from './development-preflight.mjs';

async function checked(path,dir,remaining){
  const stat=await lstat(path);
  if(stat.uid!==process.getuid()||await realpath(path)!==path||(dir?!stat.isDirectory()||!!(stat.mode&0o077):
      !stat.isFile()||stat.nlink!==1||!!(stat.mode&0o377)||stat.size>remaining))throw Error();
  if(!dir)return readFile(path);
}

export async function priorConflictFiles(scope,repo,paths){
  const i=scope.input,source=i.handoff?.resumeFrom;
  if(i.retryStep!==true||typeof source!=='string'||!/^[1-9]\d{0,18}$/.test(source)||source===scope.event||
    i.workDraft?.resumeFrom!==source||i.workDraft.supplement||!Number.isSafeInteger(i.attempt)||i.attempt<2||
    scope.inputs.some(g=>g.event===source||g.draft))return;
  try{
    const record=async key=>JSON.parse(await checked(join(scope.doc,key+'-'+source+'.json'),false,65536));
    const work=await record('work'),read=await record('read');
    if(work.task!==scope.task||(work.branchTask??scope.task)!==(i.branchPolicy?.branchTask??scope.task)||
      work.event!==source||work.step!==i.step||
      read.event!==source||!read.version||read.version!==i.handoff.version||
      work.repos.length!==scope.repos.length||scope.repos.some((r,n)=>
        r.before!==work.repos[n].base||r.prefix!==work.repos[n].prefix))return;
    const files=[];
    let remaining=2*1024*1024,count=0;
    const walk=async(name,depth)=>{
      const folder=join(scope.doc,source,name);
      await checked(folder,true);
      const entries=await readdir(folder,{withFileTypes:true});
      count+=entries.length;
      if(depth>24||count>200)throw Error();
      for(const entry of entries){
        const next=name+'/'+entry.name;
        if(entry.isDirectory()){await walk(next,depth+1);continue;}
        if(!permitted(next)||!/[.](?:java|sql|js|jsx|ts|tsx|vue|css|scss)$/i.test(next))continue;
        const path=join(folder,entry.name);
        const bytes=await checked(path,false,remaining);
        const text=bytes.toString('utf8');
        if(text.includes('\0')||!Buffer.from(text).equals(bytes)||fileIssue(next,text,0))throw Error();
        remaining-=bytes.length;
        files.push({name:next,path,sha256:createHash('sha256').update(bytes).digest('hex')});
      }
    };
    await walk(repo.prefix,0);
    if(!paths.every(f=>files.some(item=>item.name===repo.prefix+'/'+f)))return;
    return {event:source,step:i.step,draft:true,files,
      summary:'上轮未交付的冲突处理草稿，只可参考。对照本轮主线逐项复核，保留双方功能，新增迁移核对并行占号，重新实测。'};
  }catch{
    // 参考件缺失、过大或不可信时，仍可在本轮真实合并预览重新解决。
    return;
  }
}
