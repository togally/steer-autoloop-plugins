// 仅显式运行，调用真实模型，不启动业务开发。用法见 lab/README.md。
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {loadCatalog} from '../steer-engine-management/lab/nacos.mjs';
import {projectHooks} from '../steer-engine-management/lab/project.mjs';
import {runTurn} from '../steer-engine-management/lab/codex.mjs';
import {dir,store} from '../steer-engine-management/lab/files.mjs';

const [base,pin,out]=process.argv.slice(2);
if(!base||!pin||!out)throw Error('请指定手册目录、指纹和新报告路径');
const catalog=await loadCatalog({cacheDir:realpathSync(base),env:{STEER_LAB_RD_SNAPSHOT_SHA256:pin}});
const lead=catalog.roles.find(r=>r.promptKey==='steer-lead-role')?.name;
if(!lead)throw Error('本次需要明确绑定主岗');
const inputs=[
  '我想做个在平板浏览器管面包预订的小东西，早上能按取货时间排好，客人取走了勾一下。',
  '我想用 iPhone 记下看过的展览，每次贴一段感想，以后按年份翻。',
  '只要给我的摄影小组一份外拍交接清单，不开发系统。',
  '租书店要一个查书网页，店里规定代码和所有说明都放在一个仓里，先离线试用。',
  '我们需要一个单独发布的 Java 小服务，为宠物洗护排队取号，关掉重启不能丢掉排队。',
  '策展组要做互动导览，先给我一份可交接的需求说明和验收清单就好，先别做程序。',
  '做个可打印的班级值日表，在电脑浏览器里能临时换班，所有东西放在同一仓库管理。',
  '在 iPhone 上整理旅行箱，按路线存不同清单，出发前能重复使用。',
  '我常把耳机借给同事，帮我做个手机网页，知道借给谁，已经还了的也能查。',
  '合作社需要独立发布的报修受理 Java 服务，另有 iPhone 客户端查进度，现场网络不稳定。'
];
const results=[];
let next=0;
async function sample(){
  while(next<inputs.length){
    const i=next++,text=inputs[i],id=randomUUID();
    const home=realpathSync(mkdtempSync(join(tmpdir(),'steer-metric-')));
    try{
      const cwd=dir(join(home,'tasks',id,'work'));
      store(join(home,'project.json'),{version:1,instructions:'计划长期维护、将来正式接入 Steer 的新项目。本轮在本机隔离验证，不连接生产，不对外发布。'});
      const task={id,catalog,lead,scope:'rehearsal',threads:{},messages:[{role:'user',text,automated:true}]};
      const start=Date.now(),reviews=[];
      let plan,error;
      async function invoke(o){
        if(o.readOnly!==true)throw Error('立项只读');
        const res=await runTurn({...o,env:{...process.env,STEER_LAB_HOME:home}});
        if(o.independent)reviews.push(res.text);
        return res;
      }
      try{
        plan=await projectHooks(home).prepareProject({task,cwd,invoke,save(){},signal:AbortSignal.timeout(280000)});
      }catch(e){error=e.message;}
      const turns=task.planningStats?.turns??[];
      results.push({i,text,reviews,ms:Date.now()-start,turns,
        first:!!plan&&turns.length===2&&turns.every(r=>r.result==='accepted'),
        parts:plan?.parts,targets:plan?.repositories.map(r=>r.targets),ids:plan?.basis.skills.map(s=>s.clauseId),error});
    }finally{rmSync(home,{recursive:true,force:true,maxRetries:2});}
  }
}
await Promise.all([sample(),sample()]);
const ordered=results.map(r=>r.ms).sort((a,b)=>a-b);
const count=results.filter(r=>r.first).length;
writeFileSync(out,results.sort((a,b)=>a.i-b.i).map(r=>JSON.stringify(r)+'\n').join(''),{mode:0o600,flag:'wx'});
console.log({revision:catalog.revision,count,medianMs:(ordered[4]+ordered[5])/2,maxMs:ordered.at(-1)});
if(count<9||results.some(x=>x.error))process.exitCode=1;
