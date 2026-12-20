// Git 的忽略空白策略只能提供候选，不能作为通过依据。只在隔离对象库内核对，不改工作树、索引或引用。
import {createHash} from 'node:crypto';

const oid=/^[a-f0-9]{40}$/;
const maxFiles=4,maxBytes=512*1024,maxHunks=64;
function requireMatch(ok){
  if(!ok)throw Error('不能证明冲突仅由 Java 缩进造成，需复核双方改动');
}

// Java 文本块的行首空白有实际含义。只允许在普通代码状态下比较缩进。
// 不尝试解释会提前改变词法的 Unicode 转义、损坏的编码或不明确的分隔符。
function source(text){
  requireMatch(!/[\0\r\ufffd]|\\u|^(?:<{7}|={7}|>{7}|\|{7})/mu.test(text));
  const lines=text.slice(0,-1).split('\n');
  requireMatch(lines.length<=12000);
  let state='code';
  const states=[state],keys=[];
  for(const line of lines){
    const start=state;
    for(let i=0;i<line.length;i++){
      if(state==='comment'){
        if(line.startsWith('*/',i)){state='code';i++;}
      }else if(state==='text'){
        if(line[i]==='\\')i++;
        else if(line.startsWith('"""',i)){state='code';i+=2;}
      }else if(line.startsWith('//',i))break;
      else if(line.startsWith('/*',i)){state='comment';i++;}
      else if(line.startsWith('"""',i)){
        requireMatch(/^[ \t]*$/.test(line.slice(i+3)));
        state='text';
        break;
      }else if(line[i]==='"'||line[i]==="'"){
        const quote=line[i];
        while(++i<line.length&&line[i]!==quote)if(line[i]==='\\')i++;
        requireMatch(i<line.length);
      }
    }
    states.push(state);
    keys.push(start+':'+(start==='code'?line.replace(/^[ \t]+/,''):line));
  }
  requireMatch(state==='code');
  return {lines,states,keys,all:'\n'+keys.join('\n')+'\n'};
}

async function readSource(run,id){
  const size=Number(await run('cat-file','-s',id));
  requireMatch(size>0&&size<=maxBytes);
  // git() 会 trimEnd。只恢复标准的一个 LF，用 Git 对象号复核全部字节，不猜测丢失的尾空格。
  const text=await run('cat-file','blob',id)+'\n';
  requireMatch(Buffer.byteLength(text)===size&&
    createHash('sha1').update('blob '+size+'\0').update(text).digest('hex')===id);
  return source(text);
}

const part=(lines,start,stop)=>lines.slice(start,stop).join('\n');

// 零上下文 diff 仅提供行号，增减行逐字取自原始对象。复核所有未变区间，防止漏读或错位。
async function changes(run,from,to,left,right){
  const diff=await run('diff','--no-ext-diff','--no-textconv','--no-color','--no-renames',
    '--diff-algorithm=myers','--unified=0',from,to);
  const pieces=[];
  let old=0,next=0,count=0;
  for(const hit of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)){
    const removed=Number(hit[2]??1),added=Number(hit[4]??1);
    const a=Number(hit[1])-Number(removed>0),b=Number(hit[3])-Number(added>0);
    requireMatch(pieces.length<maxHunks&&a>=old&&b>=next&&a-old===b-next&&
      part(left.lines,old,a)===part(right.lines,next,b)&&removed+added>0);
    old=a+removed;next=b+added;count+=removed+added;
    requireMatch(count<=512);
    const code=[left.states[a],left.states[old],right.states[b],right.states[next]].every(s=>s==='code');
    pieces.push({a,old,b,next,code,removed,added,minus:part(left.lines,a,old),plus:part(right.lines,b,next)});
  }
  requireMatch(pieces.length&&left.lines.length-old===right.lines.length-next&&
    part(left.lines,old)===part(right.lines,next));
  return pieces;
}

function context(file,hunk){
  const start=hunk.a-3,end=hunk.old+3;
  requireMatch(start>=0&&end<=file.lines.length);
  const key='\n'+part(file.keys,start,end)+'\n';
  requireMatch(file.all.indexOf(key)===file.all.lastIndexOf(key));
  return {key,original:part(file.lines,start,end)};
}

// 仅当两个分支和候选在同一个祖先区间作出完全相同的增删或替换，才从待应用改动中扣除。
// 两侧都要有唯一的完整上下文。原文、状态、空白均逐字比较，不在文本块内做缩进推断。
function sharedReplacement(h,ancestor,versions) {
  const old=context(ancestor,h);
  return versions.every(([file,pieces])=>{
    const match=pieces.find(v=>v.a===h.a&&v.old===h.old&&v.added===h.added&&v.minus===h.minus&&v.plus===h.plus);
    if(!match)return false;
    const after=context(file,{a:match.b,old:match.next});
    const lines=ancestor.lines;
    const expected=[...lines.slice(h.a-3,h.a),...file.lines.slice(match.b,match.next),...lines.slice(h.old,h.old+3)].join('\n');
    return after.original===expected&&old.original!==expected&&
      ancestor.states[h.a]===file.states[match.b]&&ancestor.states[h.old]===file.states[match.next];
  });
}

async function verifyFile(run,ids){
  const files=[];
  for(const id of ids)files.push(await readSource(run,id));
  const [ancestor,task,base,candidate]=files;
  let main=await changes(run,ids[0],ids[2],ancestor,base);
  const applied=await changes(run,ids[1],ids[3],task,candidate);
  if(main.length>applied.length){
    const versions=[[base,main],[task,await changes(run,ids[0],ids[1],ancestor,task)],
      [candidate,await changes(run,ids[0],ids[3],ancestor,candidate)]];
    main=main.filter(h=>!sharedReplacement(h,ancestor,versions));
  }
  requireMatch(main.length===applied.length);
  let indent=false;
  for(const [n,h] of main.entries()){
    const actual=applied[n];
    requireMatch(h.code&&actual.code&&h.removed===actual.removed&&h.added===actual.added&&h.minus===actual.minus&&h.plus===actual.plus);
    const left=context(ancestor,h),right=context(task,actual);
    requireMatch(left.key===right.key);
    if(left.original!==right.original)indent=true;
  }
  requireMatch(indent);
}

export async function indentMerge(r,git){
  const run=(...args)=>git(r,...args);
  const {before,base}=r;
  requireMatch(oid.test(before)&&oid.test(base));
  const ancestor=await run('merge-base','--all',before,base);
  requireMatch(oid.test(ancestor));
  const merge=(...extra)=>run('merge-tree','--write-tree','--no-messages','-z',...extra,before,base);
  const [ordinary,...records]=(await merge()).split('\0');
  requireMatch(oid.test(ordinary)&&records.pop()===''&&records.length>0&&records.length<=3*maxFiles);
  const paths=new Map();
  for(const record of records){
    const match=/^100644 ([a-f0-9]{40}) ([123])\t((?:[\w$-]+\/)*[\w$-]+\.java)$/.exec(record);
    requireMatch(match&&match[3].length<=360);
    const [,id,stage,path]=match;
    if(!paths.has(path))paths.set(path,[]);
    const ids=paths.get(path);
    requireMatch(+stage===ids.length+1);
    ids.push(id);
  }
  requireMatch(paths.size*3===records.length);
  const [candidate,empty,...others]=(await merge('-Xignore-space-change')).split('\0');
  requireMatch(oid.test(candidate)&&empty===''&&!others.length);
  // 包括权限、增删和重命名在内，候选树与普通合并树的全部差异必须恰好是上述冲突文件。
  const changed=await run('diff','--no-ext-diff','--no-textconv','--no-renames','--name-only','-z',ordinary,candidate);
  requireMatch(changed===[...paths.keys()].join('\0')+'\0');
  for(const [path,ids] of paths){
    for(const [index,tree] of [ancestor,before,base,candidate].entries()){
      const record=await run('ls-tree','-z',tree,'--',path);
      const hash=record.slice(12,52);
      requireMatch(oid.test(hash)&&record==='100644 blob '+hash+'\t'+path+'\0');
      if(index===3)ids.push(hash);
      else requireMatch(ids[index]===hash);
    }
    await verifyFile(run,ids);
  }
  return candidate;
}
