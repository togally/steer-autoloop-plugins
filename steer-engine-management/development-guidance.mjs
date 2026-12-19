// 只认本次派单附上的版本和手册正文。旧任务、空值、个人设置和历史资料都不能替代派单标记。
export function hasGuidance(input,kind){
  const version=input.guidance?.[kind];
  return typeof version==='string'&&version.trim()!==''&&
    typeof input.rolePrompt==='string'&&input.rolePrompt.trim()!=='';
}

// 角色和指令在提示词中各出现一次。保留派单原件，供后续隔离、离线限制和项目经验校验使用。
export function taskPrompt(input,rulePrompt,inquiry){
  const {rolePrompt,skillAdvice,config,...data}=input;
  // guidance 还含仅供实时续聊的正文，普通模型只接收本轮选择的指令。
  delete data.guidance;
  const {instruction,...step}=config;
  const instructions=inquiry?[instruction?.trim()]:[instruction?.trim()||rulePrompt,rolePrompt,skillAdvice];
  const prompt=[...new Set(instructions.filter(Boolean))].join('\n');
  const material=JSON.stringify({...data,config:step},(key,value)=>
    key==='files'||(input.handoff&&key==='instructions')?undefined:value);
  return {prompt,material};
}
