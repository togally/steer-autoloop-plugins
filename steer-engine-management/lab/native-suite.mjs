// 测试岗只提供动作和断言。设备、Bundle ID、文件位置和可执行代码均来自 Worker。
const shapes = new Map([
  ['tap', 2], ['input', 3], ['visible', 2], ['button', 2], ['value', 3],
  ['scrollTo', 2], ['reopen', 1], ['label', 3]
]);
const assertions = new Set(['visible','button','value','label']);
const text = (s,limit=96) => typeof s==='string' && s.trim().length>0 && s.length<=limit &&
  s.isWellFormed() && !/[\x00-\x1F\x7F\u2028\u2029]|(?:https?|file|data):|:\/\/|Bearer\s/iu.test(s);
const valid = ok=>{if(!ok)throw Error('iOS 场景须使用受支持的动作、可观察断言和唯一名称');};
const only = (obj,keys) => obj && typeof obj==='object' && !Array.isArray(obj) &&
  Object.keys(obj).every(k=>keys.includes(k)) && keys.every(k=>Object.hasOwn(obj,k));

export function validateNativeCases(cases){
  valid(Array.isArray(cases)&&cases.length>=1&&cases.length<=8);
  const names=new Set();
  let total=0;
  for(const row of cases){
    valid(only(row,['name','steps'])&&text(row.name,64)&&!names.has(row.name.trim()));
    names.add(row.name.trim());
    const steps=row.steps;
    valid(Array.isArray(steps)&&steps.length>0&&steps.length<=32&&(total+=steps.length)<=96);
    for(const step of steps){
      valid(Array.isArray(step)&&shapes.has(step[0])&&step.length===shapes.get(step[0])&&
        step.every(v=>text(v)));
    }
    valid(assertions.has(steps.at(-1)[0]));
  }
  return cases;
}
export function parseNativeSuite(reply){
  valid(typeof reply==='string'&&reply.length<=24000);
  const source=reply.trim();
  const match=source.match(/(?:^|\n)LAB (\{[^\n]+\})$/);
  const data=JSON.parse(match?match[1]:source);
  valid(only(data,['cases']));
  return {cases:validateNativeCases(data.cases)};
}
export const nativeCasePrompt=[
  '依据本人批准的原型和本次变化设计 iOS 可执行场景。直接从当前源码找真实控件名或 accessibilityIdentifier。未实现控件请约定稳定标识给开发岗。只用合成测试数据，禁止外部链接、敏感信息及访问其他应用。',
  '先验证首页首屏，再覆盖关键路径、相邻操作和修改后重开。原有受信回归先执行。每条场景由工具重新启动同一 App，不清数据。断言后自动实拍本场景结束画面供对照，命名对应原型页面。页面切换要分场景实拍。首屏断言前不要滚动。不能真实验证的事项须在 JSON 之前写明。不能假装已经通过。',
  '末行只返回 LAB 加单行严格 JSON，例如 LAB {"cases":[{"name":"首页","steps":[["visible","项目"]]}, {"name":"详情","steps":[["scrollTo","open-detail"],["tap","open-detail"],["button","完成"]]}]}',
  '1 至 8 条场景，每条含唯一 name 和 1 至 32 步，合计最多 96 步。每个参数都是非空字符串。每场景以断言结尾。若需交互至少有一条实际操作路径。',
  '动作 ["tap","按钮标识或名称"]、["input","文本框标识或占位符","追加内容"]、["scrollTo","要滚动查找的标识或标签"]、["reopen"]。断言 ["button","可见按钮标识或名称"]、["visible","可见文字片段"]、["label","控件标识","精确标签"]、["value","文本框标识或占位符","精确值"]。不要生成其他字段、动作或代码。'
].join('\n');
