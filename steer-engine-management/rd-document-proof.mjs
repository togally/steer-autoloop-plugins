// 仅核验本轮文档提交中固定到本仓已检出历史的引用。原件、路径和摘要都不进入模型提示。
import {isUtf8} from 'node:buffer';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {promisify} from 'node:util';
import {gitCommand} from './github-account.mjs';

const exec=promisify(execFile);
const batchBytes=8*1024*1024;
const image=/\.(?:png|jpe?g|gif|webp|avif|svg|bmp|tiff?)$/i;
const asset=/\.(?:pdf|xlsx?|docx?|pptx?|mp[34]|zip|woff2?)$/i;

async function filesAt(git,r,hash){
  const files=new Map();
  for(const row of (await git(r,'ls-tree','-rlz',hash)).split('\0')){
    const file=/^100(?:644|755) blob ([0-9a-f]{40}) +(\d+)\t([^\r\n]+)$/.exec(row);
    if(file&&!file[3].includes('\uFFFD'))files.set(file[3],{oid:file[1],size:Number(file[2])});
  }
  return files;
}

// 只传 ls-tree 返回的普通文件对象号，不传文档中的 URL、路径或修订表达式。
// 不使用通用 git() 的 UTF-8 解码及 trimEnd。二进制、末尾换行和空白必须原样参与摘要。
async function readBatch(meta,selected,timeout){
  const command=gitCommand(['cat-file','--batch'],{localSource:true});
  const run=exec(command.program,command.args,{
    cwd:meta,encoding:'buffer',timeout,windowsHide:true,maxBuffer:batchBytes+128*selected.length,
    env:{...command.env,GIT_DIR:meta,GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:''}
  });
  // 子进程提早退出时仍检查退出码和返回的完整对象清单。
  run.child.stdin.on('error',()=>{}).end(selected.map(o=>o.oid+'\n').join(''));
  const {stdout}=await run;
  const results=new Map();
  let cursor=0;
  for(const {oid,size} of selected){
    const header=Buffer.from(oid+' blob '+size+'\n');
    if(!stdout.subarray(cursor,cursor+header.length).equals(header))throw Error('原件返回不符');
    cursor+=header.length;
    const body=stdout.subarray(cursor,cursor+size);
    cursor+=size;
    if(stdout[cursor++]!==10)throw Error('原件字节不完整');
    let lines=null;
    if(!body.includes(0)&&isUtf8(body)){
      lines=size&&body[size-1]!==10?1:0;
      for(let i=0;i<size;i++)if(body[i]===10)lines++;
    }
    results.set(oid,{lines,sha:createHash('sha256').update(body).digest('hex')});
  }
  if(cursor!==stdout.length)throw Error('额外原件');
  return results;
}

async function readObjects(meta,objects){
  const verified=new Map(),deadline=Date.now()+6000;
  let total=0,batch=[],bytes=0;
  const flush=async()=>{
    if(!batch.length)return;
    const remaining=deadline-Date.now();
    if(remaining<=0)throw Error('核验超时');
    for(const [id,record] of await readBatch(meta,batch,remaining))verified.set(id,record);
    batch=[];bytes=0;
  };
  try{
    for(const file of objects.values()){
      if(file.size>batchBytes||total+file.size>48*1024*1024)continue;
      if(verified.size+batch.length>=2048)break;
      if(bytes+file.size>batchBytes||batch.length>=512)await flush();
      batch.push(file);
      bytes+=file.size;
      total+=file.size;
    }
    await flush();
  }catch{ /* 超限、中断或响应异常的对象均记为未核，之前已完整核验的批次仍然有效。 */ }
  return verified;
}

// 只有该行唯一的固定原件链接可关联行末明确标注的 SHA-256。多链接、多个摘要或非快照记录不猜测归属。
function snapshot(line,match){
  const end=line.slice(match.index+match[0].length);
  const before=line.slice(0,match.index);
  if(!/^\s*[-*+]\s+\[[^\r\n]*\]\($/.test(before)||!end.startsWith(')')||
      before.slice(0,-2).includes('](')||/https?:\/\//i.test(end))return;
  const sha=/·\s+`([a-f0-9]{64})`\s*$/i.exec(end);
  if(!sha||/[a-f0-9]{64}/i.test(before+end.slice(0,sha.index)))return;
  return {sha:sha[1].toLowerCase(),attachment:/^\)\s+·\s+(?:联调附件|附件|配图或截图)\s+·/.test(end)};
}

function counter(label){
  let passed=0,failed=0,unchecked=0;
  return {
    add(ok){
      if(ok==null)unchecked++;
      else if(ok)passed++;
      else failed++;
    },
    text:()=>label+' '+(passed+failed+unchecked)+' 项（通过 '+passed+'、失败 '+failed+'、未核 '+unchecked+'）'
  };
}

function checkRange(anchor,body,missing){
  if(missing)return false;
  const span=/^#L(\d+)(?:-L(\d+))?$/.exec(anchor);
  if(!span||body?.lines==null)return;
  const first=Number(span[1]),last=Number(span[2]??span[1]);
  return first>0&&first<=last&&last<=body.lines;
}

export async function documentEvidence(git,r,tree,parents,relation){
  const evidence=[],groups=new Map(),objects=new Map();
  const root='https://github.com/'+r.path+'/blob/';
  const pattern=root.replaceAll('.','[.]')+'[0-9a-f]{40}/';
  const rows=await git(r,'grep','-IhE','-e',pattern,tree,'--');
  const token=new RegExp('(?<=^|[\\s(<])'+pattern.replace('[0-9a-f]{40}','([0-9a-f]{40})')+
    '([^#?<>\\s()]+)([^<>\\s()]*)','g');
  const links=counter('固定引用'),originals=counter('去重原件字节'),ranges=counter('行号范围'),
    digests=counter('快照 SHA-256'),attachments=counter('其中附件摘要'),pictures=counter('其中图片摘要');
  let unreadable=0;
  for(const line of rows.split('\n')){
    const matches=[...line.matchAll(token)];
    const candidate=/·\s+`[^`]*`\s*$/.test(line)||/`[a-f0-9]{64}`/i.test(line);
    const record=candidate&&matches.length===1?snapshot(line,matches[0]):undefined;
    if(candidate&&!record&&matches.length)digests.add();
    for(const [,hash,raw,anchor] of matches){
      let path;
      try{path=decodeURIComponent(raw);}catch{ /* 无法解析的引用不参与查找。 */ }
      if(!path||/[\u0000-\u001f\u007f\\\uFFFD]/.test(path)||path.split('/').some(p=>!p||p==='.'||p==='..')){
        unreadable++;links.add();
        if(anchor)ranges.add();
        if(record)digests.add();
        continue;
      }
      if(!groups.has(hash))groups.set(hash,new Map());
      const paths=groups.get(hash);
      if(!paths.has(path))paths.set(path,[]);
      paths.get(path).push({anchor,record});
    }
  }
  if(unreadable)evidence.push('另有 '+unreadable+' 处引用无法解析。');
  const current=groups.size?await filesAt(git,r,tree):null;
  const sources=new Map();
  for(const [hash,paths] of groups){
    if(!parents.has(hash)||sources.size>=8)continue;
    const source=await filesAt(git,r,hash);
    sources.set(hash,source);
    const existing=[...paths.keys()].filter(path=>source.has(path));
    const same=existing.filter(path=>source.get(path).oid===current.get(path)?.oid);
    for(const path of existing){
      const file=source.get(path);
      objects.set(file.oid,file);
    }
    evidence.push('本仓固定引用 '+hash+'（'+relation(hash)+'），去重 '+paths.size+' 个路径，原版普通文件 '+
      existing.length+' 个，其中检出树同路径内容相同 '+same.length+' 个。');
  }
  if(sources.size<groups.size)evidence.push('另有 '+(groups.size-sources.size)+' 个引用版本未核实。');
  const data=await readObjects(r.meta,objects);
  // 按固定版本和路径去重。仅当同一原件所有明确声明的摘要都匹配时，才区分原件与当前活稿。
  let identical=0,changed=0,absent=0;
  for(const [hash,paths] of groups){
    const source=sources.get(hash);
    for(const [path,refs] of paths){
      const file=source?.get(path),body=file&&data.get(file.oid);
      const missing=!!source&&!file;
      originals.add(missing?false:body!==undefined?true:undefined);
      const declared=refs.filter(ref=>ref.record);
      if(body&&declared.length&&declared.every(ref=>ref.record.sha===body.sha)){
        const live=current.get(path);
        if(!live)absent++;
        else if(live.oid===file.oid)identical++;
        else changed++;
      }
      for(const {anchor,record} of refs){
        const range=anchor?checkRange(anchor,body,missing):true;
        links.add(missing?false:body&&range);
        if(anchor)ranges.add(range);
        if(!record)continue;
        const ok=missing?false:body&&record.sha===body.sha;
        digests.add(ok);
        if(record.attachment||asset.test(path)||image.test(path))attachments.add(ok);
        if(image.test(path))pictures.add(ok);
      }
    }
  }
  if(groups.size||unreadable)evidence.push('节点以 git cat-file --batch 读取本仓固定版本 Git 原始字节。'+
    [originals,links,ranges,digests,attachments,pictures].map(item=>item.text()).join('，')+'。');
  if(identical+changed+absent)evidence.push(
    '已匹配固定摘要的原件按版本和路径去重后，与当前检出同路径字节一致 '+identical+' 份、内容已变 '+changed+' 份、当前无同名普通文件 '+absent+' 份。'+
    '原件以固定提交核验，活稿有变化不表示原件缺失。不要把活稿当成原件运行快照测试。'+
    '用本地样例独立验证篡改、失败和恢复，分开注明节点原件核验与工具实测范围。'+
    '未核、摘要失败或规定必须执行但尚未实测的检查不可写成通过。');
  return evidence;
}
