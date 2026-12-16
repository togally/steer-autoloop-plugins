// 沙箱内的预检只读当前工作区，不复制凭据、仓库地址或平台回执。最终交付仍由 Worker 独立核验。
import {createHash} from 'node:crypto';
import {lstatSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

export const permitted=name=>typeof name==='string'&&/^[\p{L}\p{N}_-][\p{L}\p{N}._ /-]*\.(?:md|txt|json|html|css|java|ts|jsx|js|mjs|tsx|sql|xml|go|py|rs|swift|kt|kts|vue|scss|sh|rb|c|cpp|h|yml|yaml|toml|properties|gradle|png|jpg|jpeg|webp|svg|docx|woff2)$/u.test(name)&&
  !name.includes('..')&&!name.includes('/.')&&!name.includes('//');

// 报错只标清单序号，不将未经核验的路径或内容写入工作台。
export function manifestIssues(files,result,repos,handoff){
  if(!Array.isArray(files)||!files.length||files.length>160)return ['清单须包含 1 至 160 项'];
  const seen=new Set(),issues=[];
  for(const [index,entry] of files.entries()){
    const name=entry?.name, label='清单第 '+(index+1)+' 项';
    if(!permitted(name)){
      issues.push(label+'路径或格式不支持，纯文本资料可另存 .txt');
      continue;
    }
    const repo=repos.find(r=>name.startsWith(r.prefix+'/'));
    if(name===result||handoff&&name==='steer-progress.md'||seen.has(name)){
      issues.push(label+'重复或列入内部文件');
    }else if(!repo&&!/^[^/]+[.](?:md|txt|json)$/.test(name)){
      issues.push(label+'不在对应仓库目录');
    }else if(repo?.kind==='docs'&&!/\.(md|txt|html|css|json|svg|png|jpe?g|webp|docx|woff2)$/i.test(name)
      ||repo?.kind==='code'&&/\.(md|docx)$/i.test(name)&&repos.some(r=>r.kind==='docs')){
      issues.push(label+'代码和文档交付目录不匹配');
    }
    seen.add(name);
  }
  return issues;
}

function checkLocal({result,repos,handoff,event,task}){
  const cwd=realpathSync(process.cwd());
  function read(name,max){
    const path=join(cwd,name);
    const stat=lstatSync(path);
    if(!stat.isFile()||stat.nlink!==1||stat.size>max||realpathSync(path)!==path)throw Error();
    return readFileSync(path);
  }
  let manifest;
  try{
    manifest=JSON.parse(read(result,65536));
    if(manifest?.event!==event||manifest?.task!==task||typeof manifest.evidence!=='string'||
       manifest.evidence.trim().length<8)throw Error();
  }catch{return ['请核对结果 JSON、任务、事件、证据及 64 KiB 限制'];}
  const issues=manifestIssues(manifest.files,result,repos,handoff);
  if(issues.length)return issues;
  let bytes=0;
  for(const [index,entry] of manifest.files.entries()){
    try{
      const body=read(entry.name,12*1024*1024-bytes);
      bytes+=body.length;
      if(createHash('sha256').update(body).digest('hex')!==entry.sha256)issues.push('清单第 '+(index+1)+' 项摘要不符');
    }catch{issues.push('清单第 '+(index+1)+' 项不可读或超过 12 MiB 总量限制');}
  }
  return issues;
}

export function installPreflight({cwd,name,event,task,repos,input}){
  const options={result:name,event,task,handoff:!!input.handoff,repos:repos.map(({kind,prefix})=>({kind,prefix}))};
  const script=readFileSync(new URL('./development-preflight.mjs',import.meta.url),'utf8')+
    '\nconst errors=checkLocal('+JSON.stringify(options)+');\n'+
    "if(errors.length){console.error(errors.join('\\n'));process.exitCode=1;}else console.log('清单预检通过，待 Worker 独立核验');\n";
  writeFileSync(join(cwd,'.steer-check.mjs'),script,{mode:0o400,flag:'wx'});
  return '结果 JSON 写好后在本轮工作区运行 node .steer-check.mjs。按提示在本轮修正文件格式、引用及摘要，再次预检。不得修改或交付预检工具，不得改名伪装不支持的文件。差异和校验表等纯文本请用 .txt，保留原件。预检无法完成时说明缺口。';
}
