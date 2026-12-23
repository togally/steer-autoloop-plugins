import {setTimeout as wait} from 'node:timers/promises';
import {createHash} from 'node:crypto';

// 模拟使用者发起需求、一次补充和一次驳回。全部样例均为虚构，岗位由主 Agent 自行选择。
// 网页是否符合实际操作预期必须另外验收，以下检查不代替最终决定。
export async function verify(url){
  const request=async(path,body)=>{
    const res=await fetch(url+'/api/'+path,body?{method:'POST',headers:{Origin:url,
      'Content-Type':'application/json','X-Lab-Request':'1','X-Lab-Automation':'verify'},body:JSON.stringify(body)}:{});
    if(!res.ok)throw Error((await res.json()).error);
    return path.startsWith('file?')?res.text():res.json();
  };
  const {worker,catalog,connected}=await request('state');
  if(!connected||worker.mode!=='codex')throw Error('需要真实在线的本机 Codex');
  const start=Date.now();
  const {taskId}=await request('command',{action:'task.start',
    text:`我健身一直用备忘录记，每次想比上回多练一点，还得往回翻。能帮我做个手机上随手能用的训练记录小网页吗？
我之前是这样记的
哑铃弯举
热身 4kg×15
正式 7.5kg×11  7.5kg×9
哑铃侧平举
3kg×14×2  4kg×`});
  console.log('健身记录 · 模拟用户测试',taskId);
  let last,answered=false;
  async function review(version){
    for(let end=Date.now()+61*60*1000;Date.now()<end;await wait(1500)){
      const task=(await request('state')).tasks.find(t=>t.id===taskId);
      if(!task)continue;
      if(task.phase!==last){last=task.phase;console.log('+'+Math.round((Date.now()-start)/1000)+'s',last);}
      const inputs=task.messages.filter(m=>m.role==='user');
      if(inputs.length!==version+Number(answered)||inputs.some(m=>!m.automated))
        throw Error('用户消息与模拟场景不一致，已停止自动操作');
      if(task.status==='waiting'&&!answered&&version===1){
        answered=true;
        end=Date.now()+61*60*1000;
        await request('command',{action:'task.message',taskId,
          text:'先我自己在手机上用，关掉再打开还能接着记。练到这个动作时我想看看上次每组做了多少，这次可能加点重量，也可能就多做一次。没记完的先留着，别替我猜。'});
        continue;
      }
      if(task.status==='review'&&task.version===version){
        const assets=task.files.filter(f=>f.preview&&/\.(html|css|m?js)$/.test(f.name));
        if(!assets.some(f=>f.name.endsWith('.html'))||task.revision!==catalog.revision||
            !task.agents.some(a=>a.status==='done'&&!/审查|测试/.test(a.name)&&a.skills?.length)||
            task.agents.filter(a=>a.status==='done'&&(a.kind?a.kind==='review':/审查|测试/.test(a.name))).length<version)
          throw Error('未核对到本轮网页、岗位手册或独立复查');
        if(task.protocol===2&&(!task.scenarios?.length||task.browser?.status!=='pass'))
          throw Error('第二版任务缺少本轮业务场景实测');
        const content=createHash('sha256');
        for(const f of assets)content.update(await request('file?taskId='+taskId+'&name='+encodeURIComponent(f.name)));
        return {elapsedMs:Date.now()-start,scenarios:task.scenarios?.length,browser:task.browser?.status,roles:[...new Set(task.agents.map(a=>a.name))],digest:content.digest('hex')};
      }
      if(task.status!=='running')throw Error(task.error||'任务尚需沟通，请在原任务继续');
    }
    throw Error('等待本轮交付超时');
  }
  const first=await review(1);
  await request('command',{taskId,version:1,action:'task.reject',
    text:'弯举有时两只手做的次数不一样。能让我在同一组分别记左手 8 次、右手 10 次吗？下回两边都能看到，原来只记一个次数的组也得留着。'});
  const second=await review(2);
  if(second.digest===first.digest)throw Error('返工后没有检测到网页变化');
  return {worker:worker.name,platform:worker.platform,source:catalog.source,revision:catalog.revision,
    taskId,answered,first,second,status:'review',browserAcceptance:'待人工实际使用验证'};
}
