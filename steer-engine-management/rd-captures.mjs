// 截图只证明指定离线文件在本次操作后的画面，不复用或改写浏览器验收记录。
import {randomBytes,createHash} from 'node:crypto';
import {lstat,open,realpath,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {maxHtml} from './rd-browser.mjs';
import {routes} from './rd-interactions.mjs';
import {DeliveryError} from './development-github.mjs';
import {captureName,captureStep} from './development-preflight.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const build='.steer-build/web/.steer-before.html';
const maxPng=5*1024*1024;
const limit=12;
export const captureGuide='截图用 sh .steer-verify.sh "实际路径.html" --capture before 或 --capture after。'+
  '默认取首屏，可追加一条 --steps 路径，最后须用 text、absent、focus、enabled 或 disabled 核对结果。'+
  'before 只用检出或只读交接中的真实旧版离线页面。没有改前页面就说明缺口，不造图。'+
  '每轮另有 '+limit+' 次截图，返回根目录两张 PNG 的名称和摘要，交付时将所需图片列入 files。'+
  '截图仅对应这次读取的 HTML 和路径，不能替代正式实测或真机验证。';

function validPath(path){
  if(!path.length)return true;
  if(path[0]!=='--steps')return false;
  try{
    const cases=routes(path.slice(1));
    return cases.length===1&&['text','absent','focus','enabled','disabled'].includes(cases[0].steps.at(-1).op);
  }catch{return false;}
}

function validImages(images){
  return Array.isArray(images)&&images.length===2&&[[1280,800],[375,667]].every(([w,h],i)=>{
    const {bytes,width,height}=images[i]||{};
    return width===w&&height===h&&Buffer.isBuffer(bytes)&&bytes.length>=45&&bytes.length<=maxPng&&
      bytes.toString('hex',0,16)==='89504e470d0a1a0a0000000d49484452'&&bytes.readUInt32BE(16)===w&&
      bytes.readUInt32BE(20)===h&&bytes.toString('hex',bytes.length-12)==='0000000049454e44ae426082';
  });
}

const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
export async function prepareCaptures(scope,plan,drivers,signal,regular,allowedHtml){
  const {cwd}=scope,root=await lstat(cwd),records=new Map();
  const active=async()=>scope.cwd===cwd&&root.isDirectory()&&await realpath(cwd)===cwd&&same(root,await lstat(cwd));
  let count=0;
  async function run(name,[flag,phase,...path]){
    const fail=summary=>({ok:false,summary});
    if(++count>limit)return fail('本轮截图次数已用完，仍可独立执行正式验收。');
    if(flag!=='--capture'||!['before','after'].includes(phase)||!validPath(path))return fail('请用 --help 核对截图参数。');
    const packed=name===build&&phase==='before'&&scope.frontendCache;
    const input=name.startsWith('.steer-input-');
    const file=join(cwd,name);
    const created=[];
    try{
      if(!captureStep(scope.input)||!await active()||!packed&&(!allowedHtml(name)||
          (input?phase!=='before':!scope.repos.some(r=>name.startsWith(r.prefix+'/')))))
        return fail('截图只接受本轮仓库或已核验的只读交接 HTML。');
      const bytes=await regular(file,maxHtml),hash=digest(bytes);
      if(input&&!scope.readSet?.files.some(f=>f.local===file&&f.sha256===hash)||
          !input&&!packed&&phase==='before'&&scope.originalFiles?.get(name)!==hash)
        return fail('未核实旧版或交接文件，请使用本轮原件。没有改前页面请说明缺口。');
      const result=await drivers.checkBrowser(bytes.toString('utf8'),{signal,path,staticView:plan.staticView,capture:true});
      if(!result?.ok)return fail(result?.summary||'隔离浏览器未能完成截图。');
      if(!validImages(result.captures))return fail('截图缺失、尺寸异常或单张超过 5 MiB。');
      if(!await active()||digest(await regular(file,maxHtml))!==hash)return fail('截图期间原件已变化，请重新截图。');
      const prefix='steer-'+phase+'-'+randomBytes(8).toString('hex');
      const files=[];
      for(const {width,height,bytes} of result.captures){
        signal.throwIfAborted();
        const image=prefix+'-'+width+'x'+height+'.png',target=join(cwd,image);
        const fd=await open(target,'wx',0o400);
        try{
          const stat=await fd.stat();
          created.push({target,stat});
          if(!stat.isFile()||stat.nlink!==1||!await active())throw Error();
          await fd.writeFile(bytes);
        }finally{await fd.close();}
        files.push({name:image,sha256:digest(bytes)});
      }
      for(const f of files)if(digest(await regular(join(cwd,f.name),maxPng))!==f.sha256)throw Error();
      signal.throwIfAborted();
      for(const f of files)records.set(f.name,{sha256:f.sha256,phase,source:name,hash,pair:prefix});
      return {ok:true,summary:'仅本次离线页面，未计入正式验收。HTML SHA-256 '+hash,files};
    }catch{
      for(const {target,stat} of created){
        try{if(await active()&&same(stat,await lstat(target)))await unlink(target);}catch{/* 不清理被替换的路径。 */}
      }
      return fail('截图未保存，请核对本轮原件和工作区。');
    }
  }
  return {run,records};
}

// 改前文件可已被改写，改后画面必须与本轮同时交付的最终 HTML 对应。
export function validateCaptures(scope,initial){
  const pairs=new Map();
  for(const file of initial.files||[]){
    if(!captureName(file.name))continue;
    const record=scope.verification?.captures?.get(file.name);
    if(!captureStep(scope.input)||!record||record.sha256!==file.sha256||record.phase==='after'&&
        !initial.files.some(f=>f.name===record.source&&f.sha256===record.hash))
      throw new DeliveryError('截图须为本轮工具生成的原图，改后图片需与交付 HTML 版本一致。');
    if(!pairs.has(record.pair))pairs.set(record.pair,{...record,names:new Set()});
    pairs.get(record.pair).names.add(file.name);
  }
  if(!scope.input?.captureRecheck||initial.outcome!=='completed')return;
  const complete=[...pairs.values()].filter(pair=>pair.names.size===2);
  if(!complete.some(a=>a.phase==='before'&&complete.some(b=>b.phase==='after'&&a.hash!==b.hash)))
    throw new DeliveryError('截图补验须交齐改前和改后各一组双宽原图，两个版本不能使用相同 HTML。');
}
