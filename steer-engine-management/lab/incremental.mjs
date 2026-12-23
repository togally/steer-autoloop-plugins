// 只在当前进程、同一个任务对象里复用上一轮完整终验的观测结果。
// 不从项目目录或任务 JSON 恢复缓存；重启、换轮、交接和失败都不能制造通过回执。
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync,readFileSync,statSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {release} from 'node:os';
import {hash,load,time} from './files.mjs';

const run=promisify(execFile);
const digest=value=>hash(JSON.stringify(value));
async function probe(file,...args){
  const {stdout}=await run(file,args,{timeout:4000,env:{LANG:'en_US.UTF-8',PATH:'/usr/bin:/bin'}});
  return stdout.trim();
}
function stamp(file){
  const {ino,mtimeMs,size}=statSync(file);
  return [file,ino,mtimeMs,size];
}
// 只探测运行器使用的本机工具。任何探测失败均回退到实际执行。
export async function nativeEnvironment({ios,java,touch}){
  const runtime=[process.version,process.platform,process.arch,release()];
  if(java){
    const jdk=await probe('/usr/libexec/java_home','-F','-v','21');
    runtime.push(stamp(join(jdk,'release')),stamp(join(jdk,'bin/java')),stamp(join(jdk,'bin/javac')));
  }
  if(ios){
    const [dev,sdk,swift]=await Promise.all([probe('/usr/bin/xcode-select','-p'),
      probe('/usr/bin/xcrun','--sdk','iphonesimulator','--show-sdk-path'),probe('/usr/bin/xcrun','--find','swiftc')]);
    runtime.push(stamp(join(dev,'usr/bin/xcodebuild')),stamp(sdk),stamp(swift));
    if(touch){
      const {devices}=JSON.parse(await probe('/usr/bin/xcrun','simctl','list','devices','booted','-j'));
      const match=Object.keys(devices).find(k=>devices[k].some(d=>d.udid===touch.simulator&&d.state==='Booted'&&d.isAvailable));
      if(!match)return null;
      runtime.push(match,...['Touch.swift','project.pbxproj','Touch.xcscheme'].map(f=>hash(readFileSync(join(import.meta.dirname,'ios-touch',f)))));
    }
  }
  return digest(runtime);
}
function sourceFiles(row,items,read){
  // 只排除目标根目录里未参与构建的 README。项目声明为资源或同步目录时按源码处理。
  const note=items.find(f=>f.name===row.path+'/README.md');
  if(!note)return items;
  if(row.tool==='ios'&&items.some(f=>f.name.endsWith('.pbxproj')&&
    /readme|PBXFileSystemSynchronizedRootGroup/i.test(read(f).toString())))return items;
  return items.filter(f=>f!==note);
}
function regression(cwd,row){
  if(row.tool!=='java')return;
  const repo=row.path===row.repo?row.repo:hash(row.path);
  const path=join(dirname(cwd),'regressions',repo+'.json');
  return existsSync(path)?digest(load(path)):null;
}

export function verificationCache(environment){
  const passes=new WeakMap();
  return async function begin({task,cwd,files,groups,plan,distribution,touch,handoff,read,force}){
    const prior=passes.get(task);
    passes.delete(task);
    const code=groups.filter(g=>['ios','java'].includes(g.row.tool));
    if(handoff||!code.length||!Number.isSafeInteger(task.inputSeq))return;
    let tools;
    try{tools=await environment({groups:code,touch});}catch{return;}
    if(!tools)return;
    const context=()=>digest([task.id,task.inputSeq,task.evidenceRevision??0,task.acceptance,task.nativeSuite,task.suite,task.visualBase,
      plan.revision,plan.planDigest,plan.checklist,plan.baseline,plan.references,distribution,touch,tools]);
    const key=context();
    // 非说明材料（例如确认过的网页原型、接口定义）变化也须重新验证。
    const shared=files.filter(f=>!code.some(g=>f.name.startsWith(g.row.path+'/'))&&!/\.(?:md|txt)$/i.test(f.name));
    const keys=new Map(code.map(({row,items})=>[row.path,
      digest([key,shared,row,sourceFiles(row,items,read),regression(cwd,row)])]));
    keys.set('@pair',digest([...keys]));
    const before=force||!prior||Date.now()-Date.parse(prior.at)>30*60*1000?null:prior;
    const results=new Map(),reuse=[];
    const sourceDigest=digest(files);
    return {
      reuse,
      current:()=>key===context(),
      async check(target,run,valid=()=>true){
        const priorResult=before?.results.get(target);
        if(priorResult&&before.keys.get(target)===keys.get(target)&&valid(priorResult.value)){
          results.set(target,priorResult);
          const {sourceDigest,sourceProof,verifiedAt}=priorResult;
          reuse.push({target,sourceDigest,sourceProof,verifiedAt});
          return structuredClone(priorResult.value);
        }
        const value=await run();
        if(value?.status==='pass')results.set(target,{sourceDigest,sourceProof:task.proofs?.length??0,
          verifiedAt:time(),value:structuredClone(value)});
        return value;
      },
      commit(){
        if(key===context())passes.set(task,{at:before&&reuse.length?before.at:time(),keys,results});
      }
    };
  };
}
