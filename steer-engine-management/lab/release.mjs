// 受信 Mac 本地命令。任务、MQTT 和网页不接受授权、团队、凭据或导出参数。
import {parseArgs} from 'node:util';
import {setTimeout as pause} from 'node:timers/promises';
import {join,resolve} from 'node:path';
import {mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {hash,dir} from './files.mjs';
import {targetsFor} from './integration.mjs';
import {prepareRelease} from './ios-build.mjs';
import {appleClient,appleTransport} from './release-apple.mjs';
import {checkProduct,checkRelease,ensure,guard,submit} from './release-flow.mjs';

async function compile(cwd,work,spec,signed){
  mkdirSync(work,{mode:0o700});
  const {run,project,converted,inspect}=await prepareRelease(cwd,work,AbortSignal.timeout(900000),signed);
  const archive=join(work,'Candidate.xcarchive'),products=join(work,'Products');
  const args=['-quiet','-project',project.path,'-scheme',project.name,'-configuration','Release',
    '-sdk','iphoneos','-destination','generic/platform=iOS','-derivedDataPath',join(work,'Derived'),
    '-disableAutomaticPackageResolution','-skipPackageUpdates','ENABLE_USER_SCRIPT_SANDBOXING=YES','COMPILER_INDEX_STORE_ENABLE=NO'];
  if(signed){
    args.push('-archivePath',archive,'DEVELOPMENT_TEAM='+spec.team,'CODE_SIGN_STYLE=Automatic','archive');
  }else args.push('CODE_SIGNING_ALLOWED=NO','CODE_SIGNING_REQUIRED=NO','CONFIGURATION_BUILD_DIR='+products,'build');
  await run('xcodebuild',args,signed?'归档失败，请检查现有签名与描述文件。':'未签名 Release 预检失败。');
  const product=await inspect(signed?join(archive,'Products','Applications'):products);
  checkProduct(spec,product);
  if(!signed)return {converted};
  const fail='签名或团队校验失败。';
  await run('codesign',['--verify','--strict','--deep',product.app],fail);
  await run('codesign',['--verify','-R=anchor apple generic and certificate leaf[subject.OU] = "'+spec.team+
    '" and identifier "'+spec.bundle+'"',product.app],fail);
  const opts=join(work,'ExportOptions.plist');
  writeFileSync(opts,JSON.stringify({method:'app-store-connect',destination:'upload',teamID:spec.team,
    signingStyle:'automatic',manageAppVersionAndBuildNumber:false,testFlightInternalTestingOnly:true,
    uploadSymbols:false}),{mode:0o600,flag:'wx'});
  await run('plutil',['-convert','xml1',opts],'导出配置生成失败。');
  return {...product,upload:()=>run('xcodebuild',['-exportArchive','-archivePath',archive,'-exportOptionsPlist',opts,
    '-exportPath',join(work,'Export')],'未取得上传成功回执，请在 Apple 核对后处理。')};
}

export const preflight=(cwd,work,spec)=>compile(cwd,work,spec,false);

async function release(v){
  ensure(process.platform==='darwin','需在受信 Mac 上执行');
  const {stageCandidate,recheck}=await import('./candidate.mjs');
  const home=resolve(v.home),id=v.id,version=Number(v.version);
  const {receipt,src,stage}=stageCandidate({home,id,version,out:dir(join(home,'release-stage')),ios:true});
  try{
    const targets=targetsFor(receipt.repos).filter(t=>t.tool==='ios');
    ensure(targets.length===1,'仅支持唯一 iOS 交付目标');
    const cwd=join(src,targets[0].path);
    const spec={candidate:hash(JSON.stringify(receipt)),app:v.app,group:v.group,team:v.team,bundle:v.bundle,
      marketing:v.marketing,build:v.build};
    checkRelease(spec);
    const verify=()=>recheck(home,receipt);
    if(!v.submit){
      const {converted}=await preflight(cwd,join(stage,'Preflight'),spec);
      verify();
      return {state:'preflight-only',task:id,version,converted,spec};
    }
    const authorize=guard(home,id,spec);
    const apple=appleClient(spec,appleTransport(home));
    const archive=async()=>{
      await preflight(cwd,join(stage,'Preflight'),spec);
      authorize();verify();
      return compile(cwd,join(stage,'Signed'),spec,true);
    };
    for(let i=0;;i++){
      const receipt=await submit({home,spec,authorize,recheck:verify,archive,apple});
      if(!['processing','awaiting-group-readback'].includes(receipt.state)||i===20)return receipt;
      await pause(15000);
    }
  }finally{rmSync(stage,{recursive:true,force:true,maxRetries:2});}
}

if(import.meta.main){
  try{
    const options=Object.fromEntries(['home','id','version','app','group','team','bundle','marketing','build']
      .map(k=>[k,{type:'string'}]));
    const {values}=parseArgs({options:{...options,submit:{type:'boolean'}}});
    const result=await release(values);
    console.log(JSON.stringify(result));
    if(!['group-verified','preflight-only'].includes(result.state))process.exitCode=2;
  }catch(e){
    console.error(!e.code&&/[\u4e00-\u9fa5]/.test(e.message)&&!/[\/\\]/.test(e.message)?e.message:'检查受信交付配置、原单与 Apple 回执后重试。');
    process.exitCode=1;
  }
}
