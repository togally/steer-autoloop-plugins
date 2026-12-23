// 对齐 Steer 的 NacosRoleCatalog，只读取已上线的目录、Prompt 和 Skill。模型进程不接触连接配置。
import {createHash,randomUUID} from 'node:crypto';
import {lstat,mkdir,readFile,realpath,rename,unlink,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {trustedPath} from '../private-path.mjs';
import {skillBody} from './nacos-archive.mjs';

const maxBytes=2*1024*1024;
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ensure=ok=>{if(!ok)throw Error('目录核对失败');};
const map=v=>v&&typeof v==='object'&&!Array.isArray(v);
const text=(v,max)=>{
  ensure(typeof v==='string'&&v.length<=max&&v.trim()&&!v.includes('\0'));
  return v.trim();
};
const key=v=>{
  ensure(typeof v==='string'&&/^[A-Za-z0-9._-]{1,120}$/.test(v));
  return v;
};
const decode=bytes=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));

function settings(env){
  // 避免把服务发现密码误发给另一个显式配置的 Lab 地址。
  const prefix=env.STEER_NACOS_SERVER_ADDR!==undefined?'STEER_NACOS_':'SPRING_CLOUD_NACOS_DISCOVERY_';
  const address=env[prefix+'SERVER_ADDR'];
  const namespace=env.STEER_ROLE_NAMESPACE;
  if(!address)return {namespace};
  const base=new URL(address.includes('://')?address:'http://'+address);
  const api=env.STEER_NACOS_API??'client';
  ensure(api==='client'||api==='console'&&prefix==='STEER_NACOS_'&&base.pathname==='/');
  ensure(!base.username&&!base.password&&!base.search&&!base.hash&&['/','/nacos','/nacos/'].includes(base.pathname));
  ensure(base.protocol==='https:'||base.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(base.hostname));
  return {namespace:key(namespace),api,url:base.origin+(api==='console'?'/v3/':'/nacos/v3/'),user:env[prefix+'USERNAME'],
    password:env[prefix+'PASSWORD']};
}

function bindings(spec){
  ensure(map(spec)&&Object.keys(spec).every(k=>['roles','skills','analysis','sources','review','version','versions'].includes(k))&&map(spec.skills)&&
    (!spec.sources||map(spec.sources))&&Array.isArray(spec.roles)&&spec.roles.length&&spec.roles.length<=64);
  const skills=Object.entries(spec.skills).map(([name,title])=>({
    name:key(name),title:text(title,80),source:key(Object.hasOwn(spec.sources||{},name)?spec.sources[name]:name)
  }));
  ensure(skills.length<=64);
  const roles=spec.roles.map(r=>{
    ensure(map(r)&&Object.keys(r).every(k=>['name','prompt','skills'].includes(k))&&Array.isArray(r.skills)&&r.skills.length<=8&&new Set(r.skills).size===r.skills.length&&
      r.skills.every(k=>Object.hasOwn(spec.skills,key(k))));
    return {name:text(r.name,80),promptKey:key(r.prompt),skills:r.skills};
  });
  const names=new Set(roles.map(r=>r.name));
  ensure(names.size===roles.length&&(roles.some(r=>r.promptKey==='steer-learn-role')||names.has('经验优化专家')));
  const review=skills.some(s=>s.name==='steer-review-dialog')?key(spec.review??'steer-review-reply'):null;
  return {roles,skills,analysis:key(spec.analysis),review};
}

function compile(raw){
  const {manifest,manuals,prompts}=raw;
  const spec=bindings(JSON.parse(text(manifest,65536)));
  const versions=new Map();
  const prompt=name=>{
    ensure(Object.hasOwn(prompts,name));
    const p=prompts[name],version=key(p.version);
    versions.set(name,version);
    return {name,version,prompt:text(p.prompt,700)};
  };
  let review=null;
  const byName=new Map();
  for(const s of spec.skills){
    ensure(Object.hasOwn(manuals,s.source));
    const item=manuals[s.source],version=key(item.version);
    versions.set('@role/'+s.name,version);
    let body=text(item.body,4000);
    if(s.name==='steer-review-dialog'){
      review=prompt(spec.review);
      body=text(review.prompt+'\n'+body,4000);
    }
    byName.set(s.name,{...s,version,body});
  }
  const roles=spec.roles.map(r=>{
    const p=prompt(r.promptKey);
    return {name:r.name,promptKey:r.promptKey,prompt:p.prompt,promptVersion:p.version,skills:r.skills.map(k=>byName.get(k))};
  });
  const analysis=prompt(spec.analysis);
  // 与服务端一致，按目录原文及资源版本的读取顺序生成版本号。
  const revision=digest([manifest,Object.fromEntries(versions)]).slice(0,12);
  return {revision,roles,skills:[...byName.values()],analysis,review};
}

// 已有控制台隧道仅开放 console 接口。按 latest 标签固定线上版本，不取编辑中或待审核的草稿。
async function onlineVersion(data,namespace,query){
  const prompt=Object.hasOwn(query,'promptKey');
  const meta=await data(prompt?'ai/prompt/governance':'ai/skills',query);
  const version=key(meta.labels?.latest);
  if(prompt)ensure(meta.promptKey===query.promptKey&&meta.latestVersion===version);
  else ensure(meta.name===query.skillName&&meta.namespaceId===namespace&&meta.enable===true);
  const rows=(prompt?meta.versionDetails:meta.versions).filter(v=>v.version===version);
  ensure(rows.length===1&&rows[0].status==='online');
  return version;
}

async function download({url,api,user,password,namespace}){
  ensure(url&&user&&password);
  const stop=new AbortController();
  const deadline=AbortSignal.timeout(90000);
  async function request(path,options={}){
    const response=await fetch(url+path,{...options,redirect:'error',
      signal:AbortSignal.any([deadline,stop.signal,AbortSignal.timeout(10000)])});
    ensure(response.status===200&&Number(response.headers.get('content-length'))<=maxBytes);
    const chunks=[];
    let total=0;
    for await(const bytes of response.body){
      ensure((total+=bytes.length)<=maxBytes);
      chunks.push(bytes);
    }
    return {bytes:Buffer.concat(chunks),headers:response.headers};
  }
  try{
    const login=await request('auth/user/login',{method:'POST',body:new URLSearchParams({username:user,password})});
    const token=text(decode(login.bytes).accessToken,8192);
    const viaConsole=api==='console';
    const headers={accessToken:token};
    if(viaConsole)headers.Authorization='Bearer '+token;
    const get=(path,query)=>request(api+'/'+path+'?'+new URLSearchParams({namespaceId:namespace,...query}),{headers});
    async function data(path,query){
      const reply=decode((await get(path,query)).bytes);
      ensure(reply.code===0&&map(reply.data));
      return reply.data;
    }
    const config=async()=>text((await data('cs/config',{
      groupName:'STEER_ROLES',group:'STEER_ROLES',dataId:'steer-role-catalog'
    })).content,65536);
    const manifest=await config(),spec=bindings(JSON.parse(manifest));
    const prompts=Object.create(null),manuals=Object.create(null);
    const verify=[];
    async function pinned(query){
      const version=await onlineVersion(data,namespace,query);
      verify.push(async()=>ensure(version===await onlineVersion(data,namespace,query)));
      return version;
    }
    const jobs=spec.skills.map(({source})=>async()=>{
      const expected=viaConsole?await pinned({skillName:source}):null;
      const response=viaConsole?await get('ai/skills/version/download',{skillName:source,version:expected}):
        await get('ai/skills',{name:source});
      const resolved=response.headers.get('X-Nacos-Skill-Resolved-Version');
      const version=key(resolved??expected);
      ensure(!viaConsole||version===expected);
      const body=skillBody(response.bytes,source);
      const old=manuals[source];
      ensure(!old||old.version===version&&old.body===body);
      manuals[source]={version,body};
    });
    for(const name of [spec.review,...spec.roles.map(r=>r.promptKey),spec.analysis].filter(Boolean)){
      jobs.push(async()=>{
        const expected=viaConsole?await pinned({promptKey:name}):null;
        const p=viaConsole?await data('ai/prompt/version',{promptKey:name,version:expected}):
          await data('ai/prompt',{promptKey:name});
        if(viaConsole)ensure(p.promptKey===name&&p.status==='online'&&p.version===expected);
        const version=key(p.version),prompt=text(p.template,700),old=prompts[name];
        ensure(!old||old.version===version&&old.prompt===prompt);
        prompts[name]={version,prompt};
      });
    }
    // 限制并发，所有条目都成功且读取期间目录未变，才允许更换快照。
    for(const work of [jobs,verify]){
      await Promise.all(Array.from({length:4},async()=>{
        while(work.length&&!stop.signal.aborted)await work.shift()();
      }));
    }
    ensure(manifest===await config());
    const raw={manifest,prompts,manuals};
    const dataText=JSON.stringify(raw);
    const leaked=[token,password].some(value=>dataText.includes(value.length<6?JSON.stringify(value):JSON.stringify(value).slice(1,-1)));
    ensure(Buffer.byteLength(dataText)<=maxBytes&&!leaked&&
      !/(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[opsu]_|github_pat_|sk-)[a-zA-Z0-9_-]{20,})/i.test(dataText));
    return raw;
  }finally{stop.abort();}
}

async function readSnapshot(file,settings){
  let stat;
  try{stat=await lstat(file);}catch(error){if(error.code==='ENOENT')return;throw error;}
  ensure(stat.isFile()&&stat.nlink===1&&stat.size<=maxBytes+1024&&trustedPath(file,stat));
  const {payload,checksum}=decode(await readFile(file));
  ensure(payload.format===1&&digest(payload)===checksum&&
    (!settings.namespace||settings.namespace===payload.namespace)&&
    (!settings.url||digest(settings.url)===payload.server));
  const catalog=compile(payload.raw);
  ensure(catalog.revision===payload.revision);
  return {catalog:{...catalog,source:'cache',syncedAt:payload.syncedAt},raw:payload.raw};
}

// 显式离线演示。外部核对过的文件摘要必须由启动者单独提供，禁止当成 Nacos 全量缓存。
async function readFrozen(dir,pin){
  try{
    ensure(typeof pin==='string'&&/^[a-f0-9]{64}$/.test(pin));
    const parent=await lstat(dir);
    ensure(parent.isDirectory()&&await realpath(dir)===dir&&trustedPath(dir,parent));
    const file=join(dir,'rd-snapshot.json'),stat=await lstat(file);
    ensure(stat.isFile()&&stat.nlink===1&&stat.size<=maxBytes&&trustedPath(file,stat));
    const bytes=await readFile(file);
    const hash=value=>createHash('sha256').update(value).digest('hex');
    ensure(hash(bytes)===pin);
    const {format,revision,manifest,prompts,manuals,observations,candidateOf}=decode(bytes);
    ensure(format==='steer-rd-frozen-v1'&&typeof revision==='string'&&/^[a-f0-9]{12}$/.test(revision));
    ensure(map(prompts)&&map(manuals)&&map(observations));
    const spec=bindings(manifest);
    const rd=spec.roles.filter(r=>r.promptKey!=='steer-mail-role');
    const names=new Set(rd.flatMap(r=>r.skills));
    const skills=spec.skills.filter(s=>names.has(s.name)).map(s=>{
      ensure(Object.hasOwn(manuals,s.source));
      const {body,version}=manuals[s.source];
      ensure(text(body,4000)===body&&version==='sha256:'+hash(body));
      return {...s,version,body};
    });
    const byName=new Map(skills.map(s=>[s.name,s]));
    ensure(Object.keys(manuals).length===new Set(skills.map(s=>s.source)).size);
    ensure(Object.keys(prompts).length===rd.length&&Object.keys(observations).length===rd.length&&rd.length);
    const roles=rd.map(r=>{
      ensure(Object.hasOwn(prompts,r.promptKey)&&Object.hasOwn(observations,r.name));
      const {prompt,version}=prompts[r.promptKey];
      ensure(Number.isSafeInteger(observations[r.name])&&observations[r.name]>0&&
        typeof version==='string'&&/^[0-9]{1,10}$/.test(version));
      // roleRevision 为任务冻结时的 Steer 岗位版本，与原生 Prompt 独立发布版本分开表示。
      return {...r,prompt:text(prompt,700),promptVersion:'rd-'+version,skills:r.skills.map(k=>byName.get(k))};
    });
    if(candidateOf!==undefined){
      ensure(typeof candidateOf==='string'&&/^[a-f0-9]{12}$/.test(candidateOf)&&revision===digest([candidateOf,manifest,prompts,manuals,observations]).slice(0,12));
      return {revision,source:'skill-candidate',roles,skills,analysis:null,review:null,warning:'隔离验证使用历史快照 '+candidateOf+' 的手册候选版，未发布至 Nacos。'};
    }
    return {revision,source:'rd-snapshot',roles,skills,analysis:null,review:null,
      warning:'离线演示使用历史任务冻结的研发岗位和绑定手册，未核对当前 Nacos。岗位标注 Steer 修订号，手册标注内容指纹。'};
  }catch{
    throw Error('离线研发快照不可用。请核对文件来源、摘要、访问权限和岗位完整性。');
  }
}

async function update(file,settings,prior){
  const raw=await download(settings);
  const catalog=compile(raw);
  if(prior){
    ensure(prior.catalog.roles.every(old=>catalog.roles.some(r=>r.name===old.name)));
    ensure(prior.catalog.skills.every(old=>catalog.skills.some(s=>s.name===old.name)));
    // 即使此次另一个资源升级，同一发布版本仍不能悄悄更换正文。
    for(const group of ['manuals','prompts']){
      for(const [name,item] of Object.entries(raw[group])){
        const old=prior.raw[group][name];
        if(old?.version===item.version)ensure(digest(item)===digest(old));
      }
    }
  }
  const syncedAt=new Date().toISOString();
  const payload={format:1,syncedAt,namespace:settings.namespace,server:digest(settings.url),revision:catalog.revision,raw};
  const temp=file+'.'+randomUUID()+'.tmp';
  try{
    await writeFile(temp,JSON.stringify({payload,checksum:digest(payload)}),{mode:0o600,flag:'wx'});
    ensure(trustedPath(temp,await lstat(temp)));
    await rename(temp,file);
  }finally{await unlink(temp).catch(()=>{});}
  return {...catalog,source:'nacos',syncedAt};
}

async function load({cacheDir,env,refresh}){
  if(env.STEER_LAB_RD_SNAPSHOT_SHA256!==undefined)return readFrozen(cacheDir,env.STEER_LAB_RD_SNAPSHOT_SHA256);
  let prior;
  try{
    const cfg=settings(env);
    const dir=resolve(cacheDir);
    await mkdir(dir,{mode:0o700,recursive:true});
    const stat=await lstat(dir);
    ensure(stat.isDirectory()&&await realpath(dir)===dir&&trustedPath(dir,stat));
    const file=join(dir,'nacos-catalog.json');
    prior=await readSnapshot(file,cfg);
    if(!refresh){
      ensure(prior);
      return prior.catalog;
    }
    return await update(file,cfg,prior);
  }catch{
    if(prior)return {...prior.catalog,warning:'Nacos 本次同步未成功，沿用上次完整目录。'};
    throw Error('Nacos 角色目录不可用。请核对连接、授权和已发布资源，未加载任何角色。');
  }
}

// 同一 Lab 会话按发起顺序完成刷新，避免先发出的慢响应覆盖刚验证的新版本。
const queues=new Map();
export async function loadCatalog({cacheDir,env=process.env,refresh=true}){
  if(typeof cacheDir!=='string'||!cacheDir.trim())throw Error('需要独立的角色目录缓存位置。');
  const dir=resolve(cacheDir);
  const pending=queues.get(dir)??Promise.resolve();
  const run=pending.then(()=>load({cacheDir:dir,env,refresh}));
  const done=run.catch(()=>{});
  queues.set(dir,done);
  try{return await run;}finally{if(queues.get(dir)===done)queues.delete(dir);}
}
