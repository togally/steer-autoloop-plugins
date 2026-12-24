// 测试岗只描述动作与预期。选择器、键名和动作均为封闭集合，不接收脚本或网址。
const shapes={
  click:['target'],fill:['target','value'],select:['target','value'],press:['target','value'],reload:[],reopen:[],
  text:['target','value'],value:['target','value'],visible:['target'],hidden:['target'],saved:['target','value']
};
const actions=new Set(['click','fill','select','press','reopen']);
const storageFaults=new Set(['read','write','denied','quota']);
const maxCases=12;
const checks=new Set(['text','value','visible','hidden','saved']);
const target=/^(?:#[a-zA-Z][a-zA-Z0-9_-]{0,79}|\[data-testid="[a-zA-Z0-9_-]{1,80}"\])$/;
const storage=/^[a-zA-Z0-9_:.-]{1,96}$/;
const valid=(v,len)=>typeof v==='string'&&v.length<=len&&v.isWellFormed()&&!v.includes('\0');
const fields=(x,names)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).every(k=>names.includes(k));
const ensure=ok=>{if(!ok)throw Error('业务场景需要有效的操作及操作后的可核对结果');};

export function validateCases(cases){
  ensure(Array.isArray(cases)&&cases.length>0&&cases.length<=maxCases&&JSON.stringify(cases).length<=24000);
  const seen=new Set();
  for(const item of cases){
    ensure(fields(item,['name','seed','steps','storageFault'])&&valid(item.name,80)&&item.name.trim()&&!seen.has(item.name));
    seen.add(item.name);
    if(Object.hasOwn(item,'storageFault'))ensure(storageFaults.has(item.storageFault));
    if(Object.hasOwn(item,'seed')){
      ensure(fields(item.seed,Object.keys(item.seed??{}))&&Object.keys(item.seed).length<=8);
      for(const [key,value] of Object.entries(item.seed))ensure(storage.test(key)&&valid(value,4096));
    }
    ensure(Array.isArray(item.steps)&&item.steps.length<=40);
    let operated=false,confirmed=false;
    for(const s of item.steps){
      ensure(typeof s?.op==='string'&&Object.hasOwn(shapes,s.op));
      const keys=shapes[s.op];
      ensure(fields(s,['op',...keys]));
      if(keys.includes('target'))ensure(valid(s.target,100)&&(s.op==='saved'?storage:target).test(s.target));
      if(keys.includes('value'))ensure(valid(s.value,512));
      if(['text','saved'].includes(s.op))ensure(s.value.trim());
      if(s.op==='saved')ensure(item.storageFault!=='read'&&item.storageFault!=='denied');
      if(s.op==='press')ensure(['Enter','Escape','Tab','Space','ArrowUp','ArrowDown'].includes(s.value));
      if(actions.has(s.op)||s.op==='reload')confirmed=false;
      if(actions.has(s.op))operated=true;
      if(operated&&checks.has(s.op)&&(!item.storageFault||s.op!=='saved'))confirmed=true;
    }
    ensure(confirmed);
  }
  return cases;
}

export const casePrompt=[
  '以测试岗身份先根据用户原话确定验收场景。选用能覆盖需求的合成样本，禁止凭据、个人隐私或外部链接。已有页面先核对控件。尚未实现时用稳定 #id 约定控件，开发者会按此实现。',
  '以 project.entry 为项目指定的交付入口，历史页面和说明文件仅作参考。对新增或变化的需求写 1 至 6 个可执行场景，与保留的用例合计不超过 '+maxCases+' 个，总 JSON 不超过 24000 字符。至少一条完整使用路径，覆盖邻近风险。要求保存时刷新后检查旧值与新值，涉及升级时另用 seed 注入旧格式。沿用未受影响的原场景，不要重复。',
  '先写清用户可观察的结果。分开核对相邻操作是否互相干扰，覆盖本单有实际意义的失败和恢复。每个场景在独立浏览器上下文中执行，不能依赖另一场景的记录。只引入用户目标需要的行为。',
  '仅回复末行 LAB 加单行严格 JSON，例如 LAB {"cases":[{"name":"名称","steps":[{"op":"fill","target":"#field","value":"样本"},{"op":"click","target":"#save"},{"op":"reload"},{"op":"text","target":"#list","value":"样本"}]}]}',
  '每个场景含 name、可选 seed（localStorage 初始键值的字符串对象）、steps（不超过 40 步）。target 仅允许 #英文标识 或 [data-testid="英文标识"]，须唯一。选择器用 ASCII 字母数字、短横线和下划线。',
  'click/visible/hidden 仅带 target。fill/select/press/text/value 带 target 和字符串 value。press 允许 Enter、Escape、Tab、Space、ArrowUp、ArrowDown。text 断言可见文字包含，value 精确断言可见表单值。saved 的 target 为本地存储键名，value 为需包含的片段。reload 无参数，只刷新当前页。reopen 无参数，关闭当前页，在同一隔离上下文重新打开原入口，可检查持久化，不代表进程重启。每条必须含交互并以断言结束。不能操作或声明已验证浏览器进程重启。',
  '需要时在场景顶层加 storageFault，模拟本场景内 localStorage 异常。denied 禁止访问，read 禁止读取，write 禁止写入和删除，quota 写入时报 QuotaExceededError。页面必须实际触发该异常，并断言用户可见结果。read 和 denied 下不能用 saved。损坏或旧格式的数据用 seed，所有值均为字符串。不要让产品增加测试入口。',
  '仅当用户本轮明确改变既有预期时可替换原场景，沿用原 name 并在 JSON 根添加 replace 数组，每项为 {"name":"原名","quote":"用户最新原话片段","reason":"替换理由"}。'
].join('\n');

// 保留旧用例。只有新输入明确改变预期才能按名称替换，同时保存前后版本与来源。
export function reviseCases(t,reply){
  const match=reply.trim().match(/(?:^|\n)LAB (\{[^\n]+\})$/);
  ensure(match&&match[1].length<=28000);
  const plan=JSON.parse(match[1]);
  ensure(fields(plan,['cases','replace']));
  const added=validateCases(plan.cases);
  const all=new Map((t.suite?.cases||[]).map(item=>[item.name,item]));
  const latest=t.messages.findLast(m=>m.role==='user');
  const changes=[];
  if('replace' in plan)ensure(Array.isArray(plan.replace)&&plan.replace.length<=all.size);
  for(const entry of plan.replace||[]){
    ensure(fields(entry,['name','quote','reason'])&&all.has(entry.name)&&added.some(c=>c.name===entry.name)
      &&valid(entry.quote,500)&&entry.quote.trim()&&latest.text.includes(entry.quote)
      &&valid(entry.reason,300)&&entry.reason.trim()&&t.suite.input!==t.inputSeq);
    changes.push({...entry,previous:all.get(entry.name)});
    all.delete(entry.name);
  }
  for(const item of added){
    if(all.has(item.name))ensure(JSON.stringify(all.get(item.name))===JSON.stringify(item));
    all.set(item.name,item);
  }
  return {input:t.inputSeq,cases:validateCases([...all.values()]),changes,automated:!!latest.automated};
}

// 不在报告中回传页面内容、脚本错误或用户输入。Playwright 负责可见性、滚动和遮挡检查。
export async function operate(page,step,navigate){
  const {op,target,value}=step;
  if(op==='reload'||op==='reopen')return navigate(op);
  if(op==='saved'){
    const ok=await page.evaluate(([key,part])=>localStorage.getItem(key)?.includes(part)===true,[target,value]);
    if(!ok)throw Error();
    return;
  }
  const el=page.locator(target);
  if(op==='hidden')return el.waitFor({state:'hidden'});
  await el.waitFor({state:'visible'});
  switch(op){
    case 'visible':return;
    case 'click':return el.click();
    case 'fill':return el.fill(value);
    case 'select':return el.selectOption({value});
    case 'press':return el.press(value);
    case 'text':if((await el.innerText()).includes(value))return;break;
    case 'value':if(await el.inputValue()===value)return;break;
  }
  throw Error();
}
