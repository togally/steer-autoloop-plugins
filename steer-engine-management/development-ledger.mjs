// 按平台冻结的阶段与该次执行回执生成 Skill 可读的独立进度文件，避免改写项目原有台账。
import {writeFileSync,renameSync,readFileSync,existsSync,lstatSync,realpathSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {join} from 'node:path';

const names=['产品调研','需求与原型','架构接口与表结构','开发联调自测','测试文档','测试与修复','验收与版本','上线与复测'];
const escape=value=>String(value??'').replace(/[\x00-\x1f]/g,' ').replaceAll('&','&amp;').replaceAll('<','&lt;')
  .replaceAll('>','&gt;').replaceAll('"','&quot;');
const sum=value=>createHash('sha256').update(value).digest('hex');
export function writeLedger(scope,files,outcome){
  const {doc,event,input}=scope;
  const path=join(doc,'progress.xml');
  if(existsSync(path)){
    if(!lstatSync(path).isFile()||realpathSync(path)!==path||lstatSync(path).size>512000)throw Error('台账路径异常');
    const before=readFileSync(path);
    if(!before.toString().includes('task="'+input.task+'"')||scope.ledgerHash&&sum(before)!==scope.ledgerHash)throw Error('台账版本已变化');
  }
  const now=new Date().toISOString();
  const phase=input.config.phase??3;
  const token=sum(input.task+':'+event).slice(0,32);
  const blocked=outcome==='blocked'||outcome==='needs_input';
  const state=blocked?'blocked':files?'awaiting_review':'running';
  const end=blocked?'<event action="block" at="'+now+'">'+(outcome==='blocked'?'执行条件未就绪':'等待本人决定')+'</event>':
    files?'<event action="submit" at="'+now+'">等待服务端验证</event>':'';
  const rows=input.ledger||[];
  const stages=names.map((name,i)=>{
    const history=rows.filter(row=>row.phase===i);
    const status=i===phase?state:history.length?'done':'outside';
    const folder=String(i+1).padStart(2,'0')+'-'+name;
    const previous=history.map(r=>`<attempt token="${sum(input.task+':'+r.event).slice(0,32)}" output="${folder}" agent="${escape(r.worker)}" model="unknown" effort="unknown"><event action="verified" at="${escape(r.at)}">${escape(r.decision)} · ${escape(r.digest)}</event></attempt>`).join('');
    const entries=(files||[]).map(f=>`<artifact path="${event}/${escape(f.name)}" sha256="${f.sha256}"/>`).join('');
    const current=i!==phase?'':`<attempt token="${token}" output="${event}" agent="${escape(input.target)}" model="unknown" effort="unknown" started_at="${scope.started}"><event action="claim" at="${scope.started}">step ${input.step} attempt ${input.attempt}</event>${entries}${end}</attempt>`;
    return `<stage id="${i+1}" name="${name}" folder="${folder}" state="${status}">${previous}${current}</stage>`;
  });
  const xml=`<?xml version="1.0" encoding="utf-8"?>\n<workflow schema="2" task="${input.task}" mode="${input.mode==='auto'?'continuous':'manual'}" start="1" through="8" current_stage="${phase+1}" state="${state}" updated_at="${now}">${stages.join('\n')}</workflow>`;
  const tmp=join(doc,'.progress-'+randomUUID());
  writeFileSync(tmp,xml,{flag:'wx',mode:0o600});
  renameSync(tmp,path);
  scope.ledgerHash=sum(xml);
  return scope.ledgerHash;
}
