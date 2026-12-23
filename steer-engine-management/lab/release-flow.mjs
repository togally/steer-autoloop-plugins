// 状态按 Apple 应用、版本和构建号归档。授权独立于任务，任何业务消息都不能授权发布。
import {existsSync,unlinkSync,writeFileSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {trustedPath} from '../private-path.mjs';
import {dir,hash,load,store,time,uuid} from './files.mjs';

export function ensure(ok,reason){if(!ok)throw Error(reason);}
const revision=s=>typeof s==='string'&&/^[1-9]\d{0,8}$/.test(s);
export function checkRelease(spec){
  ensure(/^\d{1,20}$/.test(spec.app)&&typeof spec.app==='string'&&uuid(spec.group)&&
    /^[A-Z0-9]{10}$/.test(spec.team)&&typeof spec.team==='string'&&
    /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(spec.bundle)&&typeof spec.bundle==='string'&&
    typeof spec.marketing==='string'&&/^\d{1,5}(?:\.\d{1,5}){0,2}$/.test(spec.marketing)&&
    revision(spec.build)&&/^[0-9a-f]{64}$/.test(spec.candidate),'交付目标、候选或版本无效');
}
export function checkProduct(spec,{info,issues}){
  const list=[...issues];
  if(info.CFBundleIdentifier!==spec.bundle)list.push('应用标识不一致');
  if(info.CFBundleShortVersionString!==spec.marketing)list.push('营销版本不一致');
  if(info.CFBundleVersion!==spec.build)list.push('构建号不一致');
  ensure(!list.length,list.join('，'));
}
export function guard(home,id,spec){
  checkRelease(spec);
  ensure(uuid(id),'需要有效任务编号');
  const path=join(home,'release-'+id+'.json');
  return ()=>{
    ensure(existsSync(path)&&trustedPath(path,lstatSync(path)),'缺少受信 Mac 授权');
    const auth=load(path);
    ensure(auth.action==='upload-internal-testflight'&&auth.task===id&&Date.parse(auth.expires)>Date.now()&&
      Object.keys(spec).every(key=>auth[key]===spec[key]),'请核对候选、分组和授权有效期');
  };
}

// 上传前持久化一次性意图，崩溃或传输超时时只查询，不能推断未上传并再次写入。
export async function submit({home,spec,authorize,recheck,archive,apple}){
  checkRelease(spec);
  const check=()=>{authorize();recheck();};
  check();
  const base=dir(join(home,'releases'));
  ensure(trustedPath(base,lstatSync(base)),'需要专用私有发布目录');
  const path=join(base,hash(JSON.stringify([spec.app,spec.marketing,spec.build]))+'.json');
  const lock=path+'.lock';
  try{writeFileSync(lock,String(process.pid),{mode:0o600,flag:'wx'});}
  catch{throw Error('同一构建正处理，异常退出需核对原进程后解除锁');}
  try{
    const key=hash(JSON.stringify(spec));
    let receipt=existsSync(path)?load(path):{key,spec};
    ensure(receipt.key===key,'该构建号已绑定另一候选或分组');
    const save=state=>{
      receipt={...receipt,state,updated:time()};
      store(path,receipt);
      return {...receipt};
    };
    await apple.checkDestination();
    if(!receipt.uploadIntent){
      await apple.assertUnused();
      check();
      const built=await archive();
      checkProduct(spec,built);
      await apple.checkDestination();
      await apple.assertUnused();
      check();
      receipt.uploadIntent=time();
      save('uploading');
      await built.upload();
      receipt.uploadSucceeded=time();
      save('uploaded');
    }
    const build=await apple.find();
    if(!receipt.uploadSucceeded)return save('upload-uncertain');
    if(!build)return save('processing');
    ensure(uuid(build.id)&&(!receipt.buildId||receipt.buildId===build.id),'Apple 构建身份变化，已停止');
    receipt.buildId=build.id;
    if(build.expired||['INVALID','FAILED'].includes(build.processingState))return save('failed');
    if(build.processingState!=='VALID')return save('processing');
    if(!await apple.contains(build.id)){
      if(receipt.assignmentIntent)return save('awaiting-group-readback');
      await apple.checkDestination();
      check();
      receipt.assignmentIntent=time();
      save('assigning');
      await apple.assign(build.id);
      if(!await apple.contains(build.id))return save('awaiting-group-readback');
    }
    receipt.groupChecked=time();
    return save('group-verified');
  }finally{unlinkSync(lock);}
}
