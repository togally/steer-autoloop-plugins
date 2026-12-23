import {dirname,join} from 'node:path';
import {existsSync,readFileSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dir,hash,load,manifest,store} from './files.mjs';

const testSource=name=>/^src\/test\/java\/.+\.java$/.test(name);
// 测试在交接快照中运行。失败用例单独保存在任务私有目录，不能由写入岗位替换。
export async function checkRegression({root,cwd,repo,input,signal,check}){
  const current=await check({cwd:root,signal});
  if(current.status==='skip'||!Number.isSafeInteger(input)||signal.aborted)return current;
  const state=join(dir(join(dirname(cwd),'regressions')),repo+'.json');
  const previous=existsSync(state)?load(state):null;
  const pinned=previous?.input===input?previous:null;
  if(!pinned&&!current.assertionFailed)return current;
  const files=manifest(root);
  const tests=files.filter(f=>testSource(f.name));
  const digest=hash(JSON.stringify(tests));
  if(!pinned){
    if(!tests.length||tests.reduce((sum,t)=>sum+t.size,0)>4*1024*1024)return current;
    const suite=tests.map(({name,digest})=>({name,digest,data:readFileSync(join(root,name)).toString('base64')}));
    store(state,{input,digest,suite});
    return current;
  }
  if(current.status!=='pass'||pinned.digest===digest)return current;
  const copy=realpathSync.native(mkdtempSync(join(tmpdir(),'lab-replay-')));
  function place(name,data,digest){
    if(name.split('/').some(s=>!s||s.startsWith('.')||/[\\:]/.test(s))||hash(data)!==digest)
      throw Error('回归测试快照不一致');
    const file=join(copy,name);
    dir(dirname(file));
    writeFileSync(file,data,{flag:'wx',mode:0o600});
  }
  try{
    for(const f of files)if(!testSource(f.name))place(f.name,readFileSync(join(root,f.name)),f.digest);
    for(const f of pinned.suite){
      if(!testSource(f.name))throw Error('回归测试路径异常');
      place(f.name,Buffer.from(f.data,'base64'),f.digest);
    }
    const original=await check({cwd:copy,signal});
    if(original.status!=='pass')return {status:original.status,
      summary:'新测试已通过，但相同需求下原失败用例仍未通过。请核对原请求、空值和错误分支，保留原场景，不能只改测试参数。'+original.summary};
    return {...current,summary:current.summary+' 同一需求原失败用例已独立回放通过。'};
  }finally{rmSync(copy,{recursive:true,force:true,maxRetries:2});}
}
