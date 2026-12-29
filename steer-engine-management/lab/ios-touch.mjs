// 仅信任本机操作人绑定的专用模拟器和测试计划，禁止从任务消息或项目源码指定设备。
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {realpathSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {dir,load,uuid,hash} from './files.mjs';
import {targetsFor} from './integration.mjs';
import {trustedPath} from '../private-path.mjs';

import {validateNativeCases} from './native-suite.mjs';

const destinations=new WeakMap();

export function validateTouch(plan){
  const line=s=>typeof s==='string'&&s.length&&s.length<=96&&!/[\x00-\x1F\x7F]/.test(s);
  const steps=plan?.steps;
  if(!uuid(plan?.simulator?.toLowerCase?.())||!line(plan.bundle)||!/^([a-zA-Z0-9-]+\.)+[a-zA-Z0-9-]+$/.test(plan.bundle)||
     !line(plan.repo)||!/^[a-zA-Z0-9_-]+$/.test(plan.repo)||plan.dedicated!==true||
     !Array.isArray(steps)||!steps.length||steps.length>32||!steps.some(s=>s?.[0]==='tap')||
     !['value','button','visible'].includes(steps.at(-1)?.[0])||
     steps.some(s=>!Array.isArray(s)||s.length!==({tap:2,button:2,input:3,value:3,visible:2})[s[0]]||!s.every(line)))
    throw Error('请核对专用模拟器与交互检查步骤');
  return {repo:plan.repo,bundle:plan.bundle,steps,simulator:plan.simulator.toUpperCase()};
}
export function touchPlan(home,id,repos,suite){
  if(!uuid(id))throw Error('无效的模拟器测试任务');
  const path=join(home,'ios-ui-'+id+'.json');
  const st=lstatSync(path,{throwIfNoEntry:false});
  if(!st){
    if(suite!=null)throw Error('新增 iOS 场景需要本机受信模拟器计划');
    return;
  }
  if(!st.isFile()||st.size>48000||!trustedPath(path,st))throw Error('模拟器设置须保存在本机私有文件中');
  const plan=validateTouch(load(path));
  // 操作人授权的是物理仓。仓内有多个应用时不能擅自选择安装目标。
  const apps=targetsFor(repos).filter(t=>t.tool==='ios'&&t.repo===plan.repo);
  if(apps.length!==1)throw Error('交互检查必须绑定本任务的 iOS 仓库且仓内仅有一个 iOS 目标');
  destinations.set(plan,{home,id});
  if(suite!==undefined&&suite!==null) {
    const cases=validateNativeCases(suite.cases);
    plan.cases=cases.map(({name,steps})=>{
      const start=plan.steps.length;
      plan.steps.push(...steps);
      return {name,start};
    });
    // 不传入模型指定路径，也不把设备私有路径写入计划和缓存。

  }
  return plan;
}

function png(path) {
  const st=lstatSync(path);
  if(!st.isFile()||st.nlink!==1||st.size>8*1024*1024||realpathSync.native(path)!==path)
    throw Error('实拍文件大小或来源异常');
  const bytes=readFileSync(path);
  if(bytes.length<45||!bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))||
     bytes.toString('ascii',12,16)!=='IHDR'||!bytes.readUInt32BE(16)||!bytes.readUInt32BE(20)||
     bytes.toString('ascii',bytes.length-8,bytes.length-4)!=='IEND')throw Error('缺少完整 PNG 实拍');
  return bytes;
}

export function validScreens(home,id,plan,observed) {
  if(!plan?.cases)return true;
  try{
    const rows=observed?.screens;
    return uuid(id)&&Array.isArray(rows)&&rows.length===plan.cases.length&&plan.cases.every(({name},i)=>{
      const row=rows[i];
      return row.name===name&&/^[a-f0-9]{64}$/.test(row.digest)&&row.file==='screens/'+row.digest+'.png'&&
        hash(png(join(home,'tasks',id,row.file)))===row.digest;
    });
  }catch{return false;}
}

// Xcode 回执里的标记、设备与顺序必须匹配。只导出本次显式附加的 App 画面，不导出系统截屏、日志或界面树。
async function collectScreens(plan,root,result,receipt,run,stop){
  const {home,id}=destinations.get(plan);
  const output=join(root,'attachments');
  const exported=await run(root,'xcrun',['xcresulttool','export','attachments','--path',result,'--output-path',output],stop);
  stop.throwIfAborted();
  if(exported.code)throw Error('无实拍回执');
  const rows=load(join(output,'manifest.json')).flatMap(t=>t.attachments);
  const destination=dir(join(home,'tasks',id,'screens'));
  const names=new Set();
  return plan.cases.map(({name},index)=>{
    const prefix='Steer-'+receipt+'-'+index+'-proof';
    const candidates=rows.filter(row=>row.suggestedHumanReadableName?.startsWith(prefix)&&
      row.deviceId?.toUpperCase()===plan.simulator&&row.isAssociatedWithFailure===false);
    const filename=candidates[0]?.exportedFileName;
    if(candidates.length!==1||typeof filename!=='string'||!/^[a-f0-9-]+(?:\.png)?$/i.test(filename)||names.has(filename))
      throw Error('本次关键页面实拍不完整');
    names.add(filename);
    const data=png(join(output,filename)),digest=hash(data);
    const target=join(destination,digest+'.png');
    try{writeFileSync(target,data,{mode:0o600,flag:'wx'});}catch(e){
      if(e.code!=='EEXIST'||hash(png(target))!==digest)throw e;
    }
    return {name,file:'screens/'+digest+'.png',digest};
  });
}


function tool(cwd,file,args,signal){
  return new Promise((resolve,reject)=>{
    signal.throwIfAborted();
    const child=spawn('/usr/bin/'+file,args,{cwd,detached:true,stdio:['ignore','pipe','pipe'],
      env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:process.env.HOME,LANG:'en_US.UTF-8'}});
    const abort=()=>{if(child.pid)try{process.kill(-child.pid,'SIGKILL');}catch{}};
    signal.addEventListener('abort',abort,{once:true});
    let log='';
    const output=data=>{log=(log+data).slice(-512000);};
    child.stdout.setEncoding('utf8').on('data',output);
    child.stderr.setEncoding('utf8').on('data',output);
    child.once('error',reject);
    child.once('close',code=>{
      signal.removeEventListener('abort',abort);
      resolve({code,log});
    });
  });
}
export function describeTouch(steps,n){
  const names={tap:'点击按钮',input:'填写输入框',button:'仅检查按钮存在，不点击',visible:'仅检查可见文字',value:'仅核对输入框值',scrollTo:'滚动查找',reopen:'重新启动',label:'核对标签'};
  const outline=steps.slice(Math.max(0,n-6),n).map(([op,name,value],i,rows)=>{
    const index=n-rows.length+i+1;
    return (index===n?'未通过':'已通过')+'第 '+index+' 步 '+names[op]+' '+JSON.stringify(name??'')+
      (value===undefined?'':' → '+JSON.stringify(value));
  });
  return '模拟器实际交互第 '+n+' 步未通过。请核查该步骤，不要推断后续页面状态。\n'+outline.join('\n').slice(-1000);
}

// 自动启动只针对本机已绑定且可用的专用 iOS 设备，不选择、创建、擦除其他模拟器。
export async function readySimulator(plan,signal,run=tool){
  const list=async()=>{
    const result=await run(tmpdir(),'xcrun',['simctl','list','devices','-j'],signal);
    if(result.code)return;
    return Object.entries(JSON.parse(result.log).devices)
      .filter(([key])=>key.includes('SimRuntime.iOS-')).flatMap(([,rows])=>rows)
      .find(d=>d.udid===plan.simulator&&d.isAvailable)?.state;
  };
  const state=await list();
  if(state==='Booted')return true;
  const binding=destinations.get(plan);
  if(!binding||!['Shutdown','Booting'].includes(state))return false;
  const fresh=touchPlan(binding.home,binding.id,[{path:plan.repo,tool:'ios'}]);
  if(!fresh||fresh.simulator!==plan.simulator||fresh.bundle!==plan.bundle)return false;
  const result=await run(tmpdir(),'xcrun',['simctl','bootstatus',plan.simulator,'-b'],signal);
  return result.code===0&&await list()==='Booted';
}
export async function replayTouch({plan,app,bundleId,signal,run=tool}){
  const skip=summary=>({status:'skip',summary});
  const invalid=summary=>({...skip(summary),integrityFailure:true});
  if(!app||plan.bundle!==bundleId)return invalid('应用标识与专用模拟器授权不符，未安装。');
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'steer-touch-')));
  const stop=AbortSignal.any([AbortSignal.timeout(240000),...(signal?[signal]:[])]);
  const sim=plan.simulator;
  try{
    if(!await readySimulator(plan,stop,run))return skip('专用模拟器不可用，未安装。');
    const scheme=join(root,'Touch.xcodeproj','xcshareddata','xcschemes');
    mkdirSync(scheme,{recursive:true});
    const read=name=>readFileSync(join(import.meta.dirname,'ios-touch',name),'utf8');
    const receipt=randomUUID(),starts=plan.cases?.map(row=>row.start)??[];
    const result=join(root,'proof.xcresult');
    const encoded=Buffer.from(JSON.stringify({steps:plan.steps,bundle:plan.bundle,receipt,starts})).toString('base64');
    writeFileSync(join(root,'Touch.xcodeproj','project.pbxproj'),read('project.pbxproj'));
    writeFileSync(join(scheme,'Touch.xcscheme'),read('Touch.xcscheme'));
    writeFileSync(join(root,'Touch.swift'),read('Touch.swift').replace('__PLAN_BASE64__',encoded));
    const installed=await run(root,'xcrun',['simctl','install',sim,app],stop);
    if(installed.code)return skip('模拟器安装失败，未开始交互验证。');
    const {code,log}=await run(root,'xcodebuild',['-project','Touch.xcodeproj','-scheme','Touch',
      '-destination','platform=iOS Simulator,id='+sim,'-parallel-testing-enabled','NO',
      '-resultBundlePath',result,'-derivedDataPath',join(root,'build'),'-disableAutomaticPackageResolution','-skipPackageUpdates','test'],stop);
    const marks=[...log.matchAll(new RegExp('STEER_TOUCH_'+receipt+'_STEP_([0-9]+)','g'))].map(m=>Number(m[1]));
    if(stop.aborted)return skip('模拟器检查超时或取消，未验证。');
    if(code===0&&log.includes('STEER_TOUCH_'+receipt+'_DONE')&&marks.length===plan.steps.length&&marks.every((n,i)=>n===i+1)){
      const pass={status:'pass',summary:'专用 iOS 模拟器实际交互通过 '+marks.length+' 步。',digest:hash(JSON.stringify(plan.steps))};
      if(plan.cases){
        try{
          pass.screens=await collectScreens(plan,root,result,receipt,run,stop);
          pass.summary+='已实拍 '+pass.screens.length+' 个场景，画面仍需独立比对。';
        }catch{return invalid('未取得本轮全部关键页面实拍，无法确认视觉效果。');}
      }
      return pass;
    }
    const n=marks.at(-1);
    if(code&&n&&plan.steps[n-1]&&marks.every((v,i)=>v===i+1)&&!log.includes('STEER_TOUCH_'+receipt+'_DONE')&&
        log.includes('testJourney')&&log.includes('error:'))
      {
        const scene=plan.cases?.findLast(row=>row.start<n);
        const details=scene?'场景「'+scene.name+'」第 '+(n-scene.start)+' 步。':'';
        return {status:'fix',summary:details+describeTouch(plan.steps,n)};
      }
    return invalid('没有取得完整的交互回执，请检查模拟器及测试环境。');
  }catch{return skip('模拟器交互验证未完成，请检查本机工具。');}
  finally{rmSync(root,{recursive:true,force:true,maxRetries:2});}
}
