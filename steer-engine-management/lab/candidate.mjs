// 交付副本来自本轮已核验的提交，保留逐仓来源。仅允许本地操作。
import {execFileSync} from 'node:child_process';
import {lstatSync,mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {trustedPath} from '../private-path.mjs';
import {dir,hash,load,manifest,store,uuid} from './files.mjs';
import {validatePlan} from './project.mjs';
import {validateBasis} from './planning.mjs';
import {digest} from './lead.mjs';
import {needsPair,targetsFor,webEvidence} from './integration.mjs';
import {touchPlan,validScreens} from './ios-touch.mjs';
import {assertVisualApproval} from './visual.mjs';

function check(ok,message='版本、仓库提交或项目回执已变动，请返回原单核对'){
  if(!ok)throw Error(message);
}
function confirmed(home,id,version){
  check(uuid(id)&&Number.isSafeInteger(version)&&version>=1&&trustedPath(home,lstatSync(home)));
  const root=join(home,'tasks',id),t=load(join(root,'task.json'));
  check(t.id===id&&t.scope==='rehearsal'&&['review','done'].includes(t.status)&&t.version===version);
  const plan=validatePlan(t.project),v=t.verification;
  validateBasis(t,plan);
  check(plan.delivery!=='web'||webEvidence(t),'本轮网页证据不完整或已变化');
  check(v?.planDigest===plan.planDigest,'验证目标或立项依据已变更');
  const touch=touchPlan(home,id,plan.repositories,t.nativeSuite);
  check(validScreens(home,id,touch,v?.touch),'原生实拍缺失或已变化，须在原单复验');
  assertVisualApproval(home,t);
  check(!touch&&!v?.touch||touch&&v?.touch?.status==='pass'&&v.touch.planDigest===hash(JSON.stringify(touch)),
    '模拟器交互检查要求或结果已变化，须在原单复验');
  check(!needsPair(plan)||v?.integration?.status==='pass','多端候选缺少本轮真实联调回执');
  check(v?.status==='pass'&&v.input===t.inputSeq&&v.digest===t.reviewDigest&&
    v.digest===digest(t.files)&&digest(manifest(join(root,'work')))===v.digest&&
    v.commits?.length===plan.repositories.length);
  const repos=plan.repositories.map(({path,tool,targets})=>{
    const sha=v.commits.find(c=>c.path===path)?.sha;
    check(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha));
    return targets===undefined?{path,tool,sha}:{path,targets,sha};
  });
  return {root,files:t.files,receipt:{id,version,digest:v.digest,repos,...(plan.planDigest?{planDigest:plan.planDigest}:{})}};
}
// 目标目录和工具同样影响构建，不能只复核源码摘要。
export function recheck(home,receipt){
  const latest=confirmed(home,receipt.id,receipt.version).receipt;
  check(JSON.stringify(latest)===JSON.stringify(receipt));
}
function materialize({root,files,receipt},target){
  for(const {path,sha} of receipt.repos){
    const cwd=join(root,'repositories',path+'.git');
    const git=(...args)=>execFileSync('git',['--no-replace-objects','--git-dir',cwd,...args],{
      cwd,timeout:10000,windowsHide:true,maxBuffer:10*1024*1024,stdio:['ignore','pipe','pipe'],
      env:{PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',
        ...(process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{})}});
    check(git('rev-parse','refs/heads/codex/worker-candidate').toString().trim()===sha);
    const tree=git('ls-tree','-r','-z',sha).toString('utf8').split('\0').filter(Boolean);
    const expected=files.filter(f=>f.name.startsWith(path+'/'));
    check(tree.length===expected.length&&tree.length);
    for(const row of tree){
      const [,blob,relative]=/^100644 blob ([a-f0-9]{40,64})\t(.+)$/.exec(row)||[];
      check(blob&&relative.split('/').every(part=>part&&!part.startsWith('.')&&!/[\\:\x00-\x1f]/.test(part)));
      const proof=expected.find(f=>f.name===path+'/'+relative);
      check(proof);
      const bytes=git('cat-file','blob',blob);
      check(hash(bytes)===proof.digest&&bytes.length===proof.size);
      const out=join(target,path,relative);
      dir(dirname(out));
      writeFileSync(out,bytes,{flag:'wx',mode:0o600});
    }
  }
  check(digest(manifest(target))===receipt.digest);
}
export function stageCandidate({home,id,version,out,ios}){
  const spec=confirmed(home,id,version);
  const targets=targetsFor(spec.receipt.repos);
  check(!ios||targets.some(t=>t.tool==='ios'),'本次构建要求 iOS 安装目标，但项目未包含 iOS 仓库或目标');
  // 目标必须来自已验证的文件清单，精确匹配目录边界，不能指向兄弟目录或任意本机路径。
  for(const {repo,path} of targets)
    check((path===repo||path.startsWith(repo+'/'))&&spec.files.some(file=>file.name.startsWith(path+'/')),
      '构建目标不在已核验的交付清单中');
  check(trustedPath(dir(out),lstatSync(out)),'交付目录必须是专用私有目录');
  const stage=mkdtempSync(join(out,'candidate-v'+version+'-'));
  try{
    const src=dir(join(stage,'sources'));
    materialize(spec,src);
    recheck(home,spec.receipt);
    store(join(stage,'receipt.json'),spec.receipt);
    return {stage,src,receipt:spec.receipt};
  }catch(e){rmSync(stage,{recursive:true,force:true});throw e;}
}

// 只编译 Worker 已验证的纯 Java 主源，不执行项目脚本、注解处理器或测试类。
export function packageJava(cwd,stage,path,entry){
  const bin=join(execFileSync('/usr/libexec/java_home',['-F','-v','21'],{encoding:'utf8'}).trim(),'bin');
  const scratch=mkdtempSync(join(stage,'classes-'));
  try{
    const sources=manifest(cwd).map(f=>f.name).filter(n=>/^src\/main\/java\/.+\.java$/.test(n));
    check(sources.length>0,'找不到 Java 源文件');
    const run=(tool,args)=>execFileSync(join(bin,tool),args,{cwd,timeout:30000,stdio:'pipe',
      env:{PATH:'/usr/bin:/bin',HOME:scratch,LANG:'en_US.UTF-8'}}).toString();
    run('javac',['--release','21','-encoding','UTF-8','-proc:none','-classpath',scratch,'-d',scratch,...sources]);
    const classes=manifest(scratch).map(f=>f.name).filter(n=>/^[\w$/]+\.class$/.test(n))
      .map(n=>n.slice(0,-6).replaceAll('/','.'));
    check(classes.length>0&&(!entry||classes.includes(entry)),'请核对服务入口');
    const methods=run('javap',['-public','-classpath',scratch,...(entry?[entry]:classes)]);
    const found=methods.split('Compiled from ').filter(s=>s.includes('public static void main(java.lang.String[])'))
      .map(s=>/\b(?:class|enum|interface) ([\w.$]+)/.exec(s)?.[1]).filter(s=>classes.includes(s));
    check(found.length===1,'需要唯一的 Java 服务入口');
    check(/^[a-zA-Z0-9_-]+$/.test(path));
    const jar=join(stage,path+'.jar');
    run('jar',['--create','--file',jar,'--main-class',found[0],'-C',scratch,'.']);
    return {jar,main:found[0],sha256:hash(readFileSync(jar))};
  }finally{rmSync(scratch,{force:true,recursive:true});}
}
export async function buildCandidate({home,id,version,out,ios,entry,signal}){
  const {stage,src,receipt}=stageCandidate({home,id,version,out,ios});
  const results=[];
  // Git 仍按仓库取件，构建按目标子目录运行，产物在源码外按工具和完整目标路径隔离。
  for(const {repo,path,tool} of targetsFor(receipt.repos)){
    const cwd=join(src,path);
    if(tool==='java'){
      const job=packageJava(cwd,dir(join(stage,'artifacts',tool,path)),repo,entry);
      results.push({path,status:'pass',...job});
    }
    if(tool==='ios'&&ios){
      const {buildIOS}=await import('./ios-build.mjs');
      const job=await buildIOS({...ios,cwd,out:dir(join(stage,'artifacts',tool,path)),signal});
      results.push({path,...job,...(job.ipa?{sha256:hash(readFileSync(job.ipa))}:{})});
    }
  }
  recheck(home,receipt);
  store(join(stage,'build.json'),{receipt,results});
  return {stage,results};
}
if(import.meta.main){
  const {values:v}=parseArgs({options:{home:{type:'string'},id:{type:'string'},version:{type:'string'},
    out:{type:'string'},ios:{type:'string'},entry:{type:'string'},provision:{type:'boolean'}}});
  check(!v.ios||['device','simulator'].includes(v.ios),'请指定 simulator 或 device');
  const ios=v.ios==='device'?{team:process.env.STEER_IOS_TEAM,udid:process.env.STEER_DEVICE_UDID,allowProvisioning:!!v.provision}:v.ios?{}:null;
  if(v.ios==='device')check(ios.team&&ios.udid,'请在本机指定开发团队及目标设备');
  const res=await buildCandidate({home:resolve(v.home),id:v.id,version:Number(v.version),out:resolve(v.out),entry:v.entry,ios});
  console.log(JSON.stringify(res));
  if(res.results.some(r=>r.status!=='pass'))process.exitCode=1;
}
