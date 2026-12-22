// 参数只描述离线副本上的操作。节点不执行任务提供的脚本、选择器或地址。
const keys=new Set(['Tab','Shift+Tab','Enter','Space','Escape','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End']);
const operations=new Set(['focus','click','text','absent','enabled','disabled','fill','select','start']);
const fail=summary=>({ok:false,summary});
const invalid=()=>{throw Error('请用 --help 核对操作名、参数或数量。');};

export const usage=[
  '用法 sh .steer-verify.sh "文件.html" --steps Tab "focus:查看" Enter "text:详情" Shift+Tab',
  '每项操作是一个参数。click:控件名 按可见按钮或链接操作，名称可用唯一片段，优先用无障碍名称。',
  'Tab Shift+Tab Enter Space Escape ArrowDown ArrowUp ArrowLeft ArrowRight Home End 使用真实键盘。',
  'focus:名称 核对当前焦点，不会替你移动。disabled:名称 enabled:名称 核对禁用或可用。',
  'fill:标签=文字 select:标签=选项 按标签填表。text:正文 等待目标可见，absent:正文 核对没有显示。',
  '示例 --steps "click:目录" "disabled:查询" "fill:关键词=示例" Enter "text:结果" "focus:关键词"',
  '可用 --case 分隔独立路径。start:#状态 只可放在一条路径开头。offline 和 online 仅模拟联网标志，始终禁止访问网络。',
  '每次最多 8 条路径，共 96 步。每条从全新页面开始。两种宽度逐步核验，故障按路径和步骤定位。',
  '同版文件每条失败路径都需重跑。路径参数写错才用 文件名 --correct 编号 --steps 修正后的操作。',
  '不带参数仅做基础检查。原生弹窗仍可在文件名后直接附上一至三个按钮名。'
].join('\n');

export function routes(args){
  if(!Array.isArray(args)||!args.length||args.length>104)invalid();
  const cases=[{steps:[],hash:''}];
  let count=0;
  for(const value of args){
    if(typeof value!=='string'||!value||value.length>360||/[\x00-\x1f\x7f]/.test(value))invalid();
    const current=cases.at(-1);
    if(value==='--case'){
      if(!current.steps.length||cases.length>=8)invalid();
      cases.push({steps:[],hash:''});
      continue;
    }
    const colon=value.indexOf(':');
    const op=colon<0?value:value.slice(0,colon);
    const arg=colon<0?'':value.slice(colon+1);
    if(colon<0){
      if(!keys.has(op)&&op!=='online'&&op!=='offline')invalid();
    }else if(!operations.has(op)||!arg.trim())invalid();
    if(op==='start'){
      if(current.hash||current.steps.length||!/^#[a-zA-Z0-9._~%/-]{1,100}$/.test(arg))invalid();
      current.hash=arg;
      continue;
    }
    if(++count>96)invalid();
    if(op==='fill'||op==='select'){
      const split=arg.indexOf('=');
      if(split<1||!arg.slice(0,split).trim())invalid();
      current.steps.push({op,arg:arg.slice(0,split),value:arg.slice(split+1)});
    }else current.steps.push({op,arg});
  }
  if(!cases.at(-1).steps.length)invalid();
  return cases;
}

// 内容检查使用浏览器的命中测试。整页纵向滚动及局部表格滚动均允许，不能有覆盖层挡住目标。
// 每次核对后还原滚动位置，不调用 focus 来伪造键盘焦点。
function reachable(input){
  const focus=input===true;
  const describe=el=>el?el.tagName+'['+[...document.getElementsByTagName(el.tagName)].indexOf(el)+']':'视口外';
  if(self.origin!=='null')return false;
  const root=document.querySelector('dialog:modal')||document.body;
  const nodes=focus?[document.activeElement]:[...root.querySelectorAll('h1,h2,h3,button,a[href],input,select,textarea,summary,[tabindex="0"]')];
  if(!focus)nodes.sort((a,b)=>Number(b.matches('h1,h2,h3'))-Number(a.matches('h1,h2,h3')));
  if(focus&&(!document.hasFocus()||!nodes[0]||nodes[0]===document.body||nodes[0].matches(':disabled,[aria-disabled="true"]')))return false;
  const saved=new Map();
  let count=0;
  try{
    for(const node of nodes){
      // 收起的 details 内仍可能有布局框。浏览器只显示其标题，展开后再逐个核对内部控件。
      if(!node.checkVisibility({visibilityProperty:true})){
        if(focus)return false;
        continue;
      }
      if(node.closest('[inert]'))continue;
      if(++count>300)return false;
      for(let el=node;el;el=el.parentElement){
        if((el.scrollHeight>el.clientHeight||el.scrollWidth>el.clientWidth)&&!saved.has(el))saved.set(el,[el.scrollLeft,el.scrollTop]);
        if(getComputedStyle(el).opacity==='0')return false;
      }
      const rect=node.getBoundingClientRect();
      if(!focus&&input?.skip&&node.matches('a[href]')&&node.getAttribute('href')===input.skip&&
        document.activeElement!==node&&rect.width===1&&rect.height===1&&
        [...document.links].filter(a=>a.getAttribute('href')===input.skip).length===1)continue;
      let cover;
      if(!focus)node.scrollIntoView({block:'center',inline:'center',behavior:'instant'});
      const visible=[...node.getClientRects()].some(rect=>{
        const x=(Math.max(0,rect.left)+Math.min(innerWidth,rect.right))/2;
        const y=(Math.max(0,rect.top)+Math.min(innerHeight,rect.bottom))/2;
        if(!(rect.width&&rect.height&&x>=0&&x<innerWidth&&y>=0&&y<innerHeight))return false;
        const hit=document.elementFromPoint(x,y);
        cover=hit;
        return hit&&node.contains(hit);
      });
      if(!visible){
        if(focus)return false;
        // 标签序号仅用于报错。退场时同标签的相邻节点可能接替原位置。
        document[Symbol.for('steer.obstruction')]=[node,cover];
        return describe(node)+' 被 '+describe(cover)+' 遮挡';
      }
    }
    return true;
  }finally{
    for(const [el,[left,top]] of saved)el.scrollTo({left,top,behavior:'instant'});
  }
}

class ControlIssue extends Error {}
async function control(frame,name,field=false){
  // 文字和无障碍名称均按字面量查找。多个同名控件不能静默选择第一个。
  function find(exact){
    let loc=frame.getByLabel(name,{exact}).or(frame.getByPlaceholder(name,{exact}));
    const roles=field?['textbox','searchbox','combobox','listbox','spinbutton']:
      ['button','link','textbox','searchbox','combobox','checkbox','radio','tab','switch','heading','menuitem','option','spinbutton'];
    for(const role of roles)loc=loc.or(frame.getByRole(role,{name,exact}));
    return loc.filter({visible:true});
  }
  let loc=find(true);
  if(!await loc.count())loc=find(false);
  const report=async count=>{
    const positions=await loc.evaluateAll?.(nodes=>nodes.slice(0,5).map(el=>{
      const box=el.getBoundingClientRect();
      return el.tagName+'('+Math.round(box.x)+','+Math.round(box.y)+')';
    }));
    throw new ControlIssue('控件“'+name+'”无法唯一定位，候选 '+count+' 个。'+(positions?.join('、')||''));
  };
  const count=await loc.count();
  if(count>1)await report(count);
  try{await loc.waitFor({state:'visible',timeout:2400});}
  catch{await report(await loc.count());}
  return loc;
}

async function perform(frame,page,step,counts){
  const {op,arg,value}=step;
  if(keys.has(op)){
    await page.keyboard.press(op);
    counts.keys++;
    if(op==='Tab'||op==='Shift+Tab')counts.tabs++;
    if(op==='Enter')counts.enters++;
  }else if(op==='online'||op==='offline'){
    // 不开启联网，也不让内容操纵浏览器设置。
    await frame.evaluate(online=>{
      Object.defineProperty(navigator,'onLine',{configurable:true,value:online});
      dispatchEvent(new Event(online?'online':'offline'));
    },op==='online');
    counts.simulated=true;
  }else if(op==='text'||op==='absent'){
    const loc=frame.getByText(arg,{exact:false}).filter({visible:true}).first();
    await loc.waitFor({state:op==='text'?'visible':'hidden',timeout:2800});
    counts.assertions++;
  }else{
    const field=op==='fill'||op==='select';
    const loc=await control(frame,arg,field);
    if(op==='click'){
      // 链接可能位于刚滚动的跨域预览中。先等滚动与命中位置稳定，避免点击落在上一帧。
      const before=frame.url();
      const href=await loc.evaluate(node=>node.tagName==='A'?node.getAttribute('href'):null);
      await loc.scrollIntoViewIfNeeded({timeout:1600});
      await loc.hover({timeout:1600});
      await page.waitForTimeout(120);
      await loc.click({timeout:2100,delay:40});
      if(href?.startsWith('#')&&before.split('#')[1]!==href.slice(1)){
        // 同文档链接提交后，等路由完成再读取下一屏。不要重复触发页面动作。
        await frame.waitForURL(url=>url.href!==before,{timeout:900,waitUntil:'commit'}).catch(()=>{});
      }
      counts.clicks++;
    }else if(op==='fill')await loc.fill(value,{timeout:1800});
    else if(op==='select')await loc.selectOption({label:value},{timeout:1800});
    else if(op==='focus'){
      if(!await loc.evaluate(el=>document.activeElement===el)||!await frame.evaluate(reachable,true))return false;
      counts.focus++;
      counts.assertions++;
    }else{
      if(await loc.isDisabled()!==(op==='disabled'))return false;
      counts.assertions++;
      if(op==='disabled')counts.disabled++;
    }
  }
  return true;
}

// 在独立页面上真实按键，不能改变待验路径的初始焦点。
export async function probeSkip(frame,page){
  const href=await frame.evaluate(()=>{
    const candidates=[...document.links].filter(a=>{
      const r=a.getBoundingClientRect();
      return r.width===1&&r.height===1&&a.getAttribute('href')?.startsWith('#')&&
        document.getElementById(a.getAttribute('href').slice(1));
    });
    return candidates.length===1?candidates[0].getAttribute('href'):null;
  });
  if(!href)return {ok:true};
  // 同一控件必须在退场动画结束后可见、可达，不能用程序替代真实键盘。
  await page.keyboard.press('Tab');
  await page.waitForTimeout(80);
  const focused=await frame.evaluate(id=>{
    const link=document.activeElement,r=link.getBoundingClientRect();
    return link.matches('a[href]')&&link.getAttribute('href')===id&&r.width>1&&r.height>1;
  },href);
  if(!focused||!await frame.evaluate(reachable,true)){
    // 跳转检查也可能被页面遮罩挡住，保留键盘失败并指出实际被挡的标题。
    const hit=await frame.evaluate(reachable,{skip:href});
    return fail('第 1 步（Tab）跳转链接按 Tab 后未获得可见焦点。'+(typeof hit==='string'?hit:''));
  }
  await page.keyboard.press('Enter');
  await page.waitForTimeout(90);
  const landed=await frame.evaluate(id=>{
    const target=document.getElementById(id.slice(1));
    return target&&document.activeElement===target;
  },href);
  if(!landed||!await frame.evaluate(reachable,true))return fail('跳转链接按 Enter 后未聚焦到目标。');
  return {ok:true,skip:href};
}

const sampleIntervalMs=75;
const obstructionIntervals=10;
const maximumIntervals=30;
export const observationMs=sampleIntervalMs*maximumIntervals;

// 在页面内查询，包含延迟启动的过渡。循环装饰动画没有退场终点。
function moving(obstruction){
  // 只追踪最近一次命中失败的控件、覆盖物及其祖先，避免无关区域的动画阻塞检查。
  if(!obstruction)return false;
  const related=(document[Symbol.for('steer.obstruction')]||[]).filter(node=>node&&node.isConnected!==false);
  if(!related.length)return false;
  return document.getAnimations().some(animation=>{
    const target=animation.effect?.target;
    return (animation.pending||animation.playState==='running')&&target&&
      Number.isFinite(animation.effect.getComputedTiming().endTime)&&
      related.some(node=>target===node||target.contains(node));
  });
}

export async function exercise(frame,page,steps,layout,trouble,skip){
  const counts={keys:0,tabs:0,enters:0,focus:0,assertions:0,disabled:0,clicks:0,layouts:0,simulated:false};
  const reasons={focus:'焦点没有落到指定控件，或控件被遮挡',click:'未找到唯一且可点击的目标',text:'未看到预期内容',
    absent:'仍显示预期隐藏的内容',enabled:'目标尚不可用',disabled:'目标没有禁用',fill:'未找到可输入的字段',select:'未找到下拉框或选项'};
  for(const [n,step] of steps.entries()){
    const prefix='第 '+(n+1)+' 步（'+step.op+'）';
    try{
      if(!await perform(frame,page,step,counts))return fail(prefix+reasons[step.op]+'。');
      // 等待按键和 hashchange 引起的绘制。异步业务状态用 text 等待，不通过固定长延时猜测。
      await page.waitForTimeout(45);
      const issue=await trouble();
      if(issue)return fail(prefix+issue.summary);
      const modal=await frame.locator('dialog:modal').count()>0;
      const scrolls=await frame.evaluate(layout,modal);
      if(!Number.isInteger(scrolls)||scrolls<0||scrolls>12)
        return fail(prefix+(scrolls===-2?'整页或弹窗横向溢出。':'内容为空、被截断或无法滚动。'));
      // 退场途中可能短暂露出标题。动画结束后重新累计连续三次可见的采样。
      let stable=0,obstruction,active,hit;
      for(let sample=0;sample<=maximumIntervals;sample++){
        if(sample)await page.waitForTimeout(sampleIntervalMs);
        hit=await frame.evaluate(reachable,{skip});
        if(typeof hit==='string')obstruction=hit;
        active=await frame.evaluate(moving,obstruction);
        if(active){
          stable=0;
          continue;
        }
        if(hit===true){
          stable++;
          // 静态页连续三次命中即可。发生过遮挡时保留观察窗口，防止短暂露出后再次被挡。
          if(stable>=3&&(!obstruction||sample>=obstructionIntervals))break;
        }else if(typeof hit==='string'){
          stable=0;
          obstruction=hit;
        }else return fail(prefix+'标题或控件被遮挡，或页面控件过多。');
      }
      if(stable<3)return fail(prefix+(typeof hit==='string'?hit:'等待动画结束并确认控件可见超时。'));
      if((step.op==='Tab'||step.op==='Shift+Tab')&&!await frame.evaluate(reachable,true))
        return fail(prefix+'键盘焦点逃逸或被遮挡。');
      counts.layouts++;
    }catch(error){
      if(error instanceof ControlIssue)return fail(prefix+error.message);
      return fail(prefix+(reasons[step.op]||'无法执行指定操作')+'。');
    }
  }
  return {ok:true,...counts};
}
