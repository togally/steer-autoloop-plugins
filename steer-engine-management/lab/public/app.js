'use strict';

const $=id=>document.getElementById(id);
const stateNames={queued:'排队中',running:'执行中',review:'待审核',paused:'已暂停',done:'已完成',failed:'执行失败',cancelled:'已取消',
  pending:'待执行',waiting:'等待中',idle:'空闲',finished:'已结束',completed:'已完成',active:'执行中'};
const finalStates=new Set(['done','cancelled']);
const resumable=new Set(['paused','failed']);
const sources=new Map([
  ['skill-candidate','隔离手册候选版'],['rd-snapshot','历史真实接单快照'],['cache','上次同步'],
  ['nacos','Nacos 当前读回'],['fixture','模拟']
]);
const roles={lead:'主 Agent',user:'我',system:'系统'};
const clock=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const byTime=value=>Date.parse(value)||0;
const asList=value=>Array.isArray(value)?value:[];
const compact=matchMedia('(max-width: 760px)');
const collapsed=matchMedia('(max-width: 1100px)');
const drafts=new Map();
let state=null, selected, stream, live=false, pending='', error='', rejecting=null, fileRequest, toastTimer, composing=false;
let previousId, previousMessages=[], pendingDecision, connectionGeneration=0, awaitingId;

function text(tag,value,className){
  const el=document.createElement(tag);
  if(value!=null)el.textContent=String(value);
  if(className)el.className=className;
  return el;
}
function icon(id){
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  const use=document.createElementNS(svg.namespaceURI,'use');
  svg.setAttribute('aria-hidden','true');
  use.setAttribute('href','#'+id);
  svg.append(use);
  return svg;
}
function label(status){
  const el=text('span',stateNames[status]||status||'未知','badge');
  el.dataset.status=status||'';
  return el;
}
function date(at,full=false){
  const d=new Date(at);
  if(!at||!Number.isFinite(+d))return '—';
  const now=new Date();
  if(!full&&now.toDateString()===d.toDateString())return clock.format(d);
  return (d.getFullYear()===now.getFullYear()?'':d.getFullYear()+'/')+(d.getMonth()+1)+'/'+d.getDate()+(full?' '+clock.format(d):'');
}
function bytes(size){
  if(!Number.isFinite(size)||size<0)return '';
  return size<1024?size+' B':size<1048576?Math.ceil(size/1024)+' KB':(size/1048576).toFixed(1)+' MB';
}
function current(){return state?.tasks.find(t=>t.id===selected);}
function canRun(){return !!(live&&state?.connected&&state.worker?.online);}
function toast(message){
  clearTimeout(toastTimer);
  $('toast').textContent=message;
  $('toast').hidden=false;
  toastTimer=setTimeout(()=>$('toast').hidden=true,3500);
}
function fail(message){
  $('commandError').textContent=message||'';
  $('commandError').hidden=!message;
}
function notice(){
  const message=error||(!live?'正在连接服务…':!state?.connected?'服务与执行节点尚未连接。':!state?.worker?.online?'Worker 离线，等待节点上线。':'');
  $('connection').hidden=!message;
  $('connectionText').textContent=message;
  $('retry').hidden=!error;
  $('connection').classList.toggle('error',!!error);
  $('workerDot').classList.toggle('online',canRun());
}
function renderTasks(){
  const tasks=state.tasks;
  const query=$('search').value.trim().toLowerCase();
  $('taskCount').textContent=tasks.length;
  const fragment=document.createDocumentFragment();
  for(const task of tasks){
    const name=task.title||'未命名任务';
    if(!name.toLowerCase().includes(query))continue;
    const button=text('button',null,'task');
    button.title=name;
    button.setAttribute('aria-current',String(task.id===selected));
    const row=text('span',null,'task-meta');
    row.append(label(task.status),text('time',date(task.updatedAt||task.createdAt)));
    if(task.automated)row.prepend(text('small',task.scope==='rehearsal'?'代理验证':'自动测试'));
    button.append(text('strong',name),row);
    button.onclick=()=>choose(task.id);
    fragment.append(button);
  }
  if(!fragment.childElementCount)fragment.append(text('p',query?'没有匹配的任务':'还没有任务','empty'));
  $('tasks').replaceChildren(fragment);
}
function bubble(m){
  const role=m.role==='lead'||m.role==='user'?m.role:'system';
  const item=text('article',null,'message '+role);
  const time=text('time',date(m.at));
  time.title=date(m.at,true);
  if(role==='system'){
    item.append(text('span',m.text),time);
    return item;
  }
  const body=text('div',null,'bubble');
  const heading=text('header');
  heading.append(text('strong',m.automated?(current()?.scope==='rehearsal'?'代用户验证':'自动测试 · 模拟用户'):roles[role]),time);
  body.append(heading);
  const content=text('div',null,'message-body');
  // 只解析围栏代码段。消息与文件均以纯文本插入，禁止执行收到的标签。
  String(m.text??'').split(/(```[\s\S]*?```)/g).forEach((part,i)=>{
    if(i%2)content.append(text('pre',part.slice(3,-3).replace(/^[a-z0-9_+-]*\n/i,'')));
    else if(part)content.append(document.createTextNode(part));
  });
  body.append(content);
  if(role==='lead')item.append(icon('mark'));
  item.append(body);
  return item;
}
function atBottom(){
  const el=$('stream');
  return el.scrollHeight-el.scrollTop-el.clientHeight<64;
}
function scrollToEnd(){
  $('stream').scrollTop=$('stream').scrollHeight;
  $('latest').hidden=true;
}
function renderMessages(task){
  const id=task?.id;
  const follow=previousId!==id||atBottom();
  const list=asList(task?.messages).slice().sort((a,b)=>byTime(a.at)-byTime(b.at));
  // 最后一条主 Agent 消息可能早于工具回执。只在当前版本待审时展示结果，不改写历史消息。
  if(task?.status==='review'&&task.verification?.status==='pass'){
    list.push({role:'system',at:task.updatedAt,
      text:'第 '+task.version+' 版已通过项目检查和独立复查，等你验收。'});
  }
  const box=$('messages');
  $('welcome').hidden=!!task;
  box.hidden=!task;
  let index=0;
  if(previousId===id)while(index<list.length&&index<previousMessages.length){
    const old=previousMessages[index],msg=list[index];
    if(msg.automated!==old.automated||msg.at!==old.at||msg.role!==old.role||msg.text!==old.text)break;
    index++;
  }
  if(!index)box.replaceChildren();
  else while(box.children.length>index)box.lastChild.remove();
  for(;index<list.length;index++)box.append(bubble(list[index]));
  const partial=typeof task?.partial==='string'?task.partial:task?.partial?.text||'';
  $('partial').hidden=!partial;
  if($('partialText').textContent!==partial)$('partialText').textContent=partial;
  if(task&&!list.length&&!partial)box.append(text('p','还没有消息','empty'));
  previousMessages=list;
  previousId=id;
  if(follow)requestAnimationFrame(scrollToEnd);
  else $('latest').hidden=false;
}
function datum(name,value){
  const row=text('div',null,'datum');
  row.append(text('span',name));
  if(value instanceof Node)row.append(value);
  else row.append(text('strong',value??'—'));
  return row;
}
function member(agent,config=false){
  const item=text('div',null,'member');
  const title=text('div',null,'member-name');
  title.append(icon(config?'branch':'person'),text('strong',agent.name||'未命名成员','flex'));
  if(config&&agent.promptVersion!=null)title.append(text('small',agent.promptVersion));
  if(!config&&agent.status)title.append(label(agent.status));
  item.append(title);
  if(agent.summary){
    const details=text('details');
    details.append(text('summary','查看执行记录'),text('p',agent.summary));
    item.append(details);
  }
  const skills=asList(agent.skills);
  if(skills.length){
    const chips=text('div',null,'skills');
    for(const skill of skills){
      const chip=text('span',skill.name);
      chip.title=skill.version||'';
      chips.append(chip);
    }
    const details=text('details');
    details.append(text('summary','使用的手册 · '+skills.length),chips);
    item.append(details);
  }
  return item;
}
let inspectorVersion;
function renderInfo(task){
  const {catalog={},worker={}}=state;
  $('mode').hidden=worker.mode!=='fixture';
  $('workerName').textContent=worker.name||'执行节点';
  $('workerInfo').textContent=[worker.platform,worker.mode==='fixture'?'模拟执行':worker.mode==='codex'?'Codex':worker.mode,canRun()?'在线':'未连接'].filter(Boolean).join(' · ');
  $('worker').classList.toggle('fixture',worker.mode==='fixture');
  // MQTT 心跳不重建文件按钮、展开的记录和角色手册。
  const inspectorKey=JSON.stringify([task?.id,task?.updatedAt,task?.status,task?.files,task?.agents,catalog]);
  if(inspectorVersion!==inspectorKey){
    inspectorVersion=inspectorKey;
    renderDetails(task,catalog);
  }
  renderDiagnostics(worker);
}
function renderDetails(task,catalog){
  $('progress').replaceChildren(...(task?[
    datum('状态',label(task.status)),
    ...(task.planning?[datum('立项',(task.planning.ms/1000).toFixed(1)+' 秒 · 补正 '+task.planning.patches+' 次')]:[]),
    ...(task.repairs?[datum('自动返工',task.repairs.count+' 次 · 已通过 '+task.repairs.passed+' 次')]:[]),
    ...(task.phase?[datum('阶段',task.phase)]:[]),
    ...(task.version!=null?[datum('版本',task.version)]:[]),
    ...(task.project?.parts?[datum('本地仓库',task.project.parts.join(' · '))]:[]),
    ...(task.project?.applied?[datum('立项依据',[...new Set(task.project.applied.map(s=>s.name+' · '+String(s.version??'未标版本').slice(0,15)))].join('，')||'未引用手册')]:[]),
    ...(task.verification?[datum('项目检查',task.verification.summary)]:[]),
    ...(task.browser?[datum('网页检查',task.browser.summary)]:[]),
    ...(task.revision!=null?[datum('任务配置',task.revision)]:[]),
    datum('更新',date(task.updatedAt||task.createdAt,true))
  ]:[text('p','创建任务后显示进度','muted')]));
  const files=asList(task?.files);
  $('artifacts').hidden=!files.length;
  $('fileCount').textContent=files.length;
  const fileButtons=files.map(file=>{
    const preview=file.preview===true;
    const row=text(preview?'button':'div',null,'file');
    row.title=file.name;
    row.append(icon('file'),text('span',file.name,'flex'),text('small',bytes(file.size)));
    if(preview){
      row.append(icon('chevron'));
      row.onclick=()=>previewFile(task,file);
    }else row.append(text('small','不可预览'));
    return row;
  });
  if(['review','done'].includes(task?.status)&&files.some(f=>f.preview&&f.name.endsWith('.html'))){
    const link=text('a','打开网页试用','file');
    link.href='/preview?taskId='+encodeURIComponent(task.id);
    link.target='_blank';link.rel='noopener noreferrer';
    fileButtons.unshift(link);
  }
  $('files').replaceChildren(...fileButtons);
  const agents=asList(task?.agents);
  $('agentCount').textContent=agents.length||'';
  $('agents').replaceChildren(...(agents.length?agents.map(a=>member(a)):[text('p','暂无参与成员','muted')]));
  const config=catalog||{};
  $('catalog').replaceChildren(datum('规则来源',sources.get(config.source)||config.source||'未加载'),datum('配置版本',config.revision));
  $('catalogWarning').hidden=!config.warning;
  $('catalogWarning').textContent=config.warning||'';
  $('rolesBox').hidden=!asList(config.roles).length;
  $('roles').replaceChildren(...asList(config.roles).map(r=>member(r,true)));
}
function renderDiagnostics(worker){
  $('diagnostics').replaceChildren(datum('服务',live?'已连接':'未连接'),datum('节点',worker.name),datum('最近上报',date(worker.lastSeen,true)));
  const logs=asList(state.log).slice().sort((a,b)=>byTime(b.at)-byTime(a.at)).slice(0,60);
  $('logs').replaceChildren(...logs.map(log=>{
    const row=text('p');
    row.append(text('time',date(log.at,true)),text('span',log.text));
    return row;
  }));
}
function syncControls(){
  const task=current(),active=canRun()&&!pending;
  $('scope').hidden=!!task||!state?.projectEnabled;
  const over=finalStates.has(task?.status);
  const review=task?.status==='review'&&task.version!=null;
  const resume=resumable.has(task?.status);
  const action=task?.status==='failed'?'重试':resume?'继续':'暂停';
  $('toggleRun').hidden=!resume&&!['running','queued'].includes(task?.status);
  $('toggleRun').title=action;
  $('toggleRun').replaceChildren(icon(resume?'play':'pause'),action);
  $('cancelTask').hidden=!task||over;
  $('refreshTask').hidden=!task||task.status==='review';
  for(const id of ['refreshTask','toggleRun','cancelTask','approve','reject','refreshCatalog'])$(id).disabled=!active;
  $('viewFiles').hidden=!asList(task?.files).some(file=>file.preview===true);
  $('discard').disabled=!!pending;
  $('input').readOnly=!!pending;
  $('review').hidden=task?.status!=='review'||!!rejecting;
  $('approve').disabled=$('reject').disabled=!active||!review;
  $('reviewTitle').textContent=review?'等待审核 · '+task.version:'等待审核';
  $('reviewMeta').textContent=!review?'尚未收到可审核的版本':task.verification?.status==='pass'?
    task.visual?.pass?'已核对原型与实拍 · '+task.visual.pages.join('、'):'项目检查已通过，可查看本轮交付文件':!$('viewFiles').hidden?'请先查看本轮交付文件':'核对本轮输出后决定是否通过';
  $('composer').hidden=over||resume||(task?.status==='review'&&!rejecting);
  $('finished').hidden=!over;
  if(over)$('finished').firstElementChild.textContent='任务'+stateNames[task.status];
  $('rejectHint').hidden=!rejecting;
  $('evidenceLabel').hidden=task?.status!=='running'||!!rejecting;
  if($('evidenceLabel').hidden||$('evidenceMode').dataset.task!==selected)$('evidenceMode').checked=false;
  $('evidenceMode').dataset.task=selected;
  $('input').placeholder=$('evidenceMode').checked?'描述看到的问题，主 Agent 将在当前工作结束后一起检查…':rejecting?'告诉主 Agent 需要修改的地方…':task?'补充要求或提问…':'描述任务目标、要求或交付内容…';
  const stale=rejecting&&(!review||rejecting.id!==task.id||rejecting.version!==task.version);
  $('rejectHint').firstElementChild.textContent=stale?'版本已更新，请取消后重新审核':rejecting?'驳回修改 · '+rejecting.version:'';
  $('send').disabled=!active||!$('input').value.trim()||$('composer').hidden||!!stale||!!awaitingId;
  $('send').setAttribute('aria-label',rejecting?'提交驳回意见':task?'发送消息':'创建任务');
  $('send').title=$('send').getAttribute('aria-label');
  $('send').classList.toggle('rejecting',!!rejecting);
}
function render(){
  notice();
  if(!state){syncControls();return;}
  const task=current();
  $('title').textContent=task?.title||'新建任务';
  $('title').title=$('title').textContent;
  document.title=$('title').textContent+' · Worker Lab';
  $('status').hidden=!task;
  $('status').textContent=stateNames[task?.status]||task?.status||'';
  $('status').dataset.status=task?.status||'';
  $('taskError').hidden=!task?.error;
  $('taskError').textContent=task?.error||'';
  renderTasks();
  renderInfo(task);
  syncControls();
  renderMessages(task);
}

function setPanel(panel=''){
  $('layout').dataset.panel=panel;
  $('overlay').hidden=!panel;
  for(const id of ['sidebar','main','inspector'])$(id).inert=!!panel&&id!==panel;
  if(panel)$(panel).querySelector('.side-close').focus();
}
function choose(id){
  if(pending)return;
  if(!rejecting)drafts.set(selected??null,$('input').value);
  selected=id;
  rejecting=null;
  awaitingId=null;
  $('input').value=drafts.get(id)||'';
  setPanel();
  fail('');
  render();
  if(id===null)$('input').focus();
}
function applyState(next){
  if(!Array.isArray(next?.tasks))throw new Error('任务状态格式不正确');
  const updated=t=>byTime(t.updatedAt||t.createdAt);
  state={...next,worker:next.worker||{},tasks:next.tasks.slice().sort((a,b)=>updated(b)-updated(a))};
  if(awaitingId&&state.tasks.some(t=>t.id===awaitingId)){
    selected=awaitingId;
    awaitingId=null;
  }
  if(selected===undefined)selected=state.tasks[0]?.id??null;
  if(selected!=null&&!current()){
    selected=null;
    rejecting=null;
    $('input').value=drafts.get(null)||'';
    fail('原任务已不在列表中，已切换到新建任务。');
  }
  render();
}
async function request(url,options={}){
  const response=await fetch(url,{cache:'no-store',redirect:'error',...options});
  let result;
  try{result=await response.json();}
  catch{throw new Error('服务响应格式异常（HTTP '+response.status+'）');}
  if(!response.ok||result?.error)throw new Error(result?.error||'请求失败（HTTP '+response.status+'）');
  return result;
}
async function refresh(){
  // 事件流已送达更新时，忽略较慢的快照响应。
  const generation=++connectionGeneration;
  try{
    const next=await request('/api/state');
    if(generation===connectionGeneration)applyState(next);
  }catch(e){
    if(generation===connectionGeneration){error='读取任务失败，'+e.message;live=false;render();}
  }
}
function connect(){
  stream?.close();
  live=false;
  error='';
  render();
  refresh();
  const source=new EventSource('/api/events');
  stream=source;
  source.onmessage=event=>{
    if(source!==stream)return;
    ++connectionGeneration;
    try{
      live=true;
      error='';
      applyState(JSON.parse(event.data));
    }catch(e){
      live=false;
      error='读取实时状态失败，'+e.message;
      render();
    }
  };
  source.onerror=()=>{
    if(source!==stream)return;
    ++connectionGeneration;
    live=false;
    error='实时连接中断，正在重新连接…';
    render();
  };
}
async function command(action,args={}){
  if(pending)return;
  const task=current();
  if(!canRun())return fail('尚未连接执行节点，请等待连接恢复。');
  const body={action,...args};
  if(action==='task.start'&&state?.projectEnabled)body.scope=$('scope').value;
  if(action.startsWith('task.')&&action!=='task.start'){
    if(!task)return fail('找不到当前任务，请刷新后再试。');
    body.taskId=task.id;
  }
  if(task?.status==='review'&&action.startsWith('task.')&&!['task.approve','task.reject','task.cancel'].includes(action))
    return fail('请先通过本轮审核或驳回修改。');
  if(['task.approve','task.reject'].includes(action)&&
      (task.status!=='review'||args.version==null||task.version!==args.version))
    return fail('审核版本已变更，请先查看最新一轮。');
  fail('');
  pending=action;
  syncControls();
  try{
    const result=await request('/api/command',{
      method:'POST',headers:{'Content-Type':'application/json','X-Lab-Request':'1'},body:JSON.stringify(body)
    });
    if(result?.ok!==true)throw new Error('服务未确认本次操作，请核对任务状态。');
    if(args.text){
      $('input').value=rejecting?drafts.get(selected)||'':'';
      if(!rejecting)drafts.delete(selected??null);
      rejecting=null;
    }
    if(action==='task.start'){
      awaitingId=result.taskId;
      if(!awaitingId)toast('已提交，请在任务列表查看最新任务。');
    }
    if(action==='catalog.refresh')toast('已请求刷新角色配置');
    if(action==='task.status')toast('已查询任务状态');
    if(action==='task.evidence')toast('复测结果已排队');
    if(action==='task.reject')toast('已提交修改意见');
    if(action==='task.approve')toast('已提交审核结果');
    if(action==='task.message')scrollToEnd();
    await refresh();
  }catch(e){
    fail(e.message);
    if($('layout').dataset.panel)toast(e.message);
  }finally{
    pending='';
    syncControls();
  }
}
async function previewFile(task,file){
  const controller=new AbortController();
  fileRequest=controller;
  $('dialogTitle').textContent=file.name;
  $('preview').hidden=false;
  $('preview').textContent='正在读取…';
  $('dialogNote').textContent='只读文本预览';
  $('dialogActions').hidden=true;
  $('viewer').showModal();
  try{
    const query=new URLSearchParams({taskId:task.id,name:file.name});
    const response=await fetch('/api/file?'+query,{signal:controller.signal,cache:'no-store',redirect:'error'});
    const content=await response.text();
    if(!response.ok){
      let reason=content;
      try{reason=JSON.parse(content).error||reason;}catch{}
      throw new Error(reason||'HTTP '+response.status);
    }
    if(fileRequest===controller)$('preview').textContent=content||'空文件';
  }catch(e){
    if(fileRequest===controller)$('preview').textContent='读取失败，'+e.message;
  }
}
function confirmTask(action){
  const task=current();
  if(!task||pending)return;
  const cancel=action==='task.cancel';
  pendingDecision={action,id:task.id,version:task.version};
  $('dialogTitle').textContent=cancel?'取消这个任务？':'通过本轮审核？';
  $('dialogNote').textContent=(task.title||'当前任务')+(cancel?' 将停止执行。':' · 版本 '+task.version);
  $('preview').hidden=true;
  $('dialogActions').hidden=false;
  $('confirm').textContent=cancel?'取消任务':'确认通过';
  $('confirm').classList.toggle('danger',cancel);
  $('viewer').showModal();
  $('dismiss').focus();
}
$('viewer').onclose=()=>{
  pendingDecision=null;
  fileRequest?.abort();
  fileRequest=null;
  $('preview').textContent='';
};
$('closeDialog').onclick=$('dismiss').onclick=()=>$('viewer').close();
$('confirm').onclick=()=>{
  const decision=pendingDecision;
  $('viewer').close();
  if(!decision||decision.id!==current()?.id)return fail('任务已变化，请重新选择。');
  command(decision.action,decision.action==='task.approve'?{version:decision.version}:{});
};
$('newTask').onclick=$('again').onclick=()=>choose(null);
$('evidenceMode').onchange=syncControls;
$('toggleRun').onclick=()=>command(resumable.has(current()?.status)?'task.resume':'task.pause');
$('cancelTask').onclick=()=>confirmTask('task.cancel');
$('refreshTask').onclick=()=>command('task.status');
$('refreshCatalog').onclick=()=>command('catalog.refresh');
$('approve').onclick=()=>confirmTask('task.approve');
$('reject').onclick=()=>{
  const task=current();
  if(!task||task.version==null||task.status!=='review')return;
  drafts.set(selected,$('input').value);
  rejecting={id:selected,version:task.version};
  $('input').value='';
  syncControls();
  $('input').focus();
};
$('discard').onclick=()=>{
  rejecting=null;
  $('input').value=drafts.get(selected)||'';
  syncControls();
  $('input').focus();
};
$('composer').onsubmit=event=>{
  event.preventDefault();
  if(composing||$('send').disabled)return;
  const text=$('input').value.trim();
  if(rejecting)command('task.reject',{text,version:rejecting.version});
  else if($('evidenceMode').checked&&current()?.status==='running')command('task.evidence',{text,version:current().version});
  else command(current()?'task.message':'task.start',{text});
};
$('input').oninput=syncControls;
$('input').oncompositionstart=()=>{composing=true;};
$('input').oncompositionend=()=>{composing=false;};
$('input').onkeydown=event=>{
  if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing&&!composing&&event.keyCode!==229&&!compact.matches){
    event.preventDefault();
    $('composer').requestSubmit();
  }
};
let followEnd=true;
$('stream').onscroll=()=>{followEnd=atBottom();$('latest').hidden=followEnd;};
new ResizeObserver(()=>{if(followEnd)scrollToEnd();else $('latest').hidden=atBottom();}).observe($('stream'));
$('latest').onclick=scrollToEnd;
$('retry').onclick=connect;
$('search').oninput=()=>{if(state)renderTasks();};
$('searchToggle').onclick=()=>{
  const input=$('search');
  input.hidden=!input.hidden;
  $('searchToggle').setAttribute('aria-expanded',String(!input.hidden));
  if(input.hidden){input.value='';if(state)renderTasks();}
  else input.focus();
};
$('openTasks').onclick=()=>setPanel('sidebar');
$('openInfo').onclick=()=>setPanel('inspector');
$('viewFiles').onclick=()=>{
  if(collapsed.matches)setPanel('inspector');
  $('artifacts').scrollIntoView({block:'nearest'});
  $('files').querySelector('button')?.focus();
};
for(const btn of document.querySelectorAll('.side-close, #overlay'))btn.onclick=()=>setPanel();
document.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&!$('viewer').open)setPanel();
});
for(const query of [compact,collapsed])query.addEventListener('change',()=>setPanel());
connect();
