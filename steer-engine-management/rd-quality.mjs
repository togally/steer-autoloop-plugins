// 只补充本次派单的自检要求，不改变已有 Skill、评审意见、授权范围或用户确认。
import {frontendRecheckAllowed,qualityIssue,qualityRules,phaseFileIssue,verifyText,textReference} from './development-preflight.mjs';
import {DeliveryError} from './development-github.mjs';
import {hasGuidance} from './development-guidance.mjs';

export function qualityGuide(input){
  if(!input.quality)return '';
  const phase=input.quality.design;
  const development=input.quality.development;
  const live=input.quality.due.some(d=>d.live);
  const {newDefectOnly,extendedRetest}=input.quality;
  const limit=extendedRetest?'三项复测占用一个常规名额，另可报最多 7 项，合计最多 10 项。':'常规最多 8 项，独立复测另计。';
  const fallback=!hasGuidance(input,'report');
  const applicability=input.clientScopeReview?
    '当前仅复核原客户端岗位范围。实查无改动且唯一原问题已解决时，按原编号和原标题填 RESOLVED，允许 notApplicable。detail 和首份文本须同时包含原编号和逐字相同的核验依据 evidence，至少 8 字。其他情况如实处理，不可豁免。':
    '有问题不可填 notApplicable。';
  return [
    input.scopeCheckVersion===1&&'无改动的岗位核验同样需要交付。首行直接写实查结果，不以“没事可做”或 NOTHING 开头。核验记录交根目录 txt 或 md。',
    input.scopeReceiptEvent&&'仅重新核验当前岗位，不改仓库。核实不涉及才交 completed 和 notApplicable，发现问题如实报阻塞。',
    '本轮自检与交接。先读已有项目、确认的例子、交接索引和 quality.due。carry 仅提示历史情况，逐条核实，不能作为授权或通过依据。',
    fallback&&'先检查本步能解决的全部问题，补样例、修正、复测最终文件。原型只有一种样例时，自行增加第二种验证筛选和隔离。'+
      '覆盖成功、失败、取消和重试等路径。负向场景按预期通过只写入测试依据，不把场景名称或历史失败报成风险。',
    input.quality.due.some(d=>d.repairRetest)&&'repairRetest 是新增缺陷复测。按原编号和原标题逐项复测，evidence 写本轮输入和实际观察，至少 8 字，原文保存到首份文本。'+
      '引用报告用《完整文件名》，可省略扩展名，放在清单前 4 项。报告名不计入观察字数。未修复则保留 OPEN，原实测逐条保留。',
    '结果 JSON 顶层另填 quality，格式 {"version":1,"items":[]}。无问题保持空数组，'+limit+'保留原有 evidence、评审 gate、逐条答复、handoff 和审批。',
    fallback&&'首行只说结果和确需本人决定的事。不要复述测试日志、内部编号或已交接事项。',
    '每项填 title（100 字内）、kind（browser、java 或 general）、status、evidence（实际复验依据或缺口，160 字内）和 suggestion（下一步或推荐，120 字内，已解决可省略）。'+
      '完成时每条 due 必须原样引用 id 和 kind 回答一次，不能再次填 DEFERRED。'+applicability+'新项不填 id。转交才填 step。字段均用简短单行，不写账号、凭据或私有路径。',
    'RESOLVED 只记已复验的问题。browser 和 java 必须用本轮节点工具实测通过，general 写清本轮交付的文件、方法和结果。不得降级类型、拿模拟记录代替真实联调或自行放行。',
    'DEFERRED 只用于当前阶段无法完成、后续确能验证的事项（如真实权限隔离），写清原因、测试方法与通过条件。'+
      '只选 quality.targets 中的整数 step，按 remaining 名额交接。browser、java 要匹配目标 kind。不能指定收件人、操作或权限。',
    (phase||development)&&'开发自测只交可在项目内复现的检查。真机、真实账户和外部服务联调先逐项核对已排期内容，'+
      '已有覆盖不再交接，不以改名重复安排。新增外部实测先完成本步可做的工作，按阶段使用 DESIGNED 或 IMPLEMENTED，'+
      '仅交给 integration=true 的测试步骤。禁止用普通 DEFERRED 提前派给自测，缺真实环境不能声称已验。'+
      '需要本地自测和外部验证时分开记录，保留各自的验收条件。验收只按确认的范围，不将后续扩展或文档示例变成本版门槛。',
    input.quality.scheduled?.length&&'quality.scheduled 只读，列出后续已安排的事项，step 用派单原下标，live 表示必须真实验证。'+
      '逐项比较本人约定和既有安排，已覆盖的后续验证不得重复填 OPEN、DEFERRED 或 IMPLEMENTED，不得在本步提前结案。'+
      '没有空余名额不代表尚未安排。核对后仅说明已安排的去向，完成本步实现和本地验证。'+
      '这不能替代本轮 due，每条到期项仍须按原编号和原条件逐一验证，不得用安排证明功能通过。',
    '交付前逐句对照任务要求、本人补充、历史缺口和实测记录。除了 due'+(phase?' 和按下文 DESIGNED 交接的实测事项':'')+'，明确要求后续核验、下次检出或联调后才可验证的事项如尚未安排才作为新项写入 DEFERRED。'+
      '把遗漏项补齐再交付。不可只写进说明或因当前测试已通过而省略。没有合法接收步骤时，明确本次交付边界，必验条件未满足则报告受阻。不要凭空新增验证要求。',
    '当前问题修复后仍需补测填 OPEN，outcome 填 blocked，保留成果和复现方法。只有必须本人决定才填 DECISION，outcome 填 needs_input。'+
      (fallback?'一次列全取舍和建议。':'')+
      'blocked 仅列 OPEN，needs_input 仅列 DECISION。未完成的 due 会保留并占用名额。实测失败按原验收工具和草稿流程接续。',
    newDefectOnly&&'先复测原两项。只有两项均已修复，且另有一个全新独立缺陷时，才允许填 repairStep。'+
      '此时 items 只列这一个新问题，不填 id，不得用旧问题改名或重报。旧问题仍有缺口时沿用原编号和原标题报 OPEN、blocked，不填 repairStep。'+
      '全部通过则按原两项逐一填 RESOLVED，交 completed。',
    extendedRetest&&'三项修复都要按原编号和原标题逐一复测。本轮不得再退回开发，不填 repairStep，未通过仍须如实报阻塞。',
    input.quality.repairTargets&&'本轮若能稳定复现实现缺陷且明确责任，把该缺陷列在 quality.items 第一条，填 OPEN、general，outcome 填 blocked。'+
      '第一项 evidence 写输入、预期和实际，原文放入首份 md、txt 或 json，suggestion 写修正和回归方法，各至少 8 字。'+
      '在 quality 内与 items 同级增加整数 repairStep，只选以下对应岗位的 step，平台将退回开发并重新走评审自测。'+
      (newDefectOnly?'':'已满 8 项时可另外报告一条新复现的缺陷，不得借用 live 编号。')+
      '环境、权限、联调条件缺失、live 到期项、未复现、责任不明、本人决定均不填 repairStep。可选岗位 '+JSON.stringify(input.quality.repairTargets),
    development&&'普通开发先做完本步代码和全部本地测试。阻塞时只报本步缺口，后续联调、实盘或真机验收勿重复报作本步 OPEN。'+
      '已有 canTransfer=true 的 general 到期项在本步完成后沿用原 id，填 status=IMPLEMENTED，outcome=completed，step 选有名额的 integration=true 测试步骤。'+
      '新发现的同类联调项用同一格式且不填 id。evidence 写清本轮清单中实际修改的实现文件名（含扩展名）与已补功能，'+
      'sample 原文摘录开发 evidence JSON 中 detail 的本地测试方法及实际结果，各 8 至 160 字。suggestion 写后续真实验证方法和通过条件，无须另写报告。'+
      '这只移交剩余实测，不能直接 RESOLVED。不得交出未做完的代码、失败的测试、需要本人决定的事项。缺实现、缺合法测试步骤或本步未通过时仍须如实受阻。',
    frontendRecheckAllowed(input)&&'平台已核对本岗位既有实现。先核对修改要求，在工作区根的独立副本内逐项复测。'+
      '如果所有本地到期项通过、没有新增问题、本岗位无需改动，保留全部仓库原样，按原版复验交付，不要为了结案做无意义修改。'+
      '此时 outcome=completed，evidence 填 JSON 字符串，implementation=rechecked，detail 写本轮复测方法和结果。'+
      'quality.items 仅按原编号、原标题和原 kind 逐项填 RESOLVED，每项 evidence 写不同的操作和实际观察，各至少 8 字。'+
      '只交工作区根的一份 UTF-8 纯文本 .txt，包含 detail 和各项 evidence 原文，只记录本轮已通过的本地结果，保留正常 handoff。'+
      '有实际改动按 implemented 交付，无法通过如实受阻。不得沿用上轮证据或用离线结果证明真实联调。',
    phase&&'技术资料核对。先查本项目的实际路由、接口定义、测试、手册与历史证据，比较版本，再对照节点提供的官方资料和已知样例。'+
      '缺少真实响应时，先构造最小合成样例并在本轮离线运行，覆盖正常和异常，说明依据、输入、预期、实际和未知项。'+
      '禁止用模拟结论证明真实能力。切勿申请或输出密钥、访问真实账户、扩大网络权限。已足以完成设计时，不因缺少真实账号或样本停止。',
    phase&&input.quality.targets.some(t=>t.integration)&&'仅剩真实环境验证时，设计核验与真实联调分开交付。填 outcome=completed，单项 status=DESIGNED，kind=general，'+
      '新问题不填 id，已有问题必须是 canSplit=true 并沿用 id。step 只选带 integration=true 的最近合适测试步骤。'+
      'evidence 写已核对的项目或文档依据和未能证明的范围，sample 写合成输入、预期和实际结果，各 8 至 160 字，二者原文写入 files[0] 文本（md、txt、json）。'+
      'suggestion 写明实测方法和通过条件。本人决定、授权、本步强制实测、影响设计可行性的关键未知或缺少合法测试步骤仍须如实受阻。',
    input.quality.documentScope===true&&'本轮交付范围是文档仓库。逐项核验本轮检出的归档正文、版本、引用、冲突和维护工具。'+
      '文中业务示例核对来源、边界、反例和归档隔离，不因此操作真实账户、收发消息、改产品或声称对应产品已经实测。'+
      'live 项须在真实检出的文档版本上实际运行维护工具、回查原件并记录命令、版本及观察结果。只读文字、模拟或仅有节点摘要均不足以结案。'+
      '不能把明确要求的远端网页或其他真实联调改成本地检查，缺少必验证据如实保留。',
    live&&'带 live=true 的到期项必须真实联调。只在已有授权环境实测，写具体观察值、环境和结果到首份 md、txt 或 json 的正文，'+
      '将原文摘入 evidence（8 至 160 字），该项另填 verification=INTEGRATION 才能 RESOLVED。仅有模拟样例、未授权或不能实测时，保留原编号并说明缺口，不能延期或结案。'
  ].filter(Boolean).join('\n');
}

export function confirmQuality(input,manifest,data){
  if(!input.quality)return;
  // 协调器已将不实的完成声明降为受阻，整份自报结论失效。保留节点实测、草稿和原有返工路径。
  if(manifest.outcome==='completed'&&data.outcome==='blocked'&&data.checks?.passed===false)return;
  const rules=qualityRules(input);
  const reference=textReference(verifyText(input),manifest.evidence,data.files?.[0]);
  const issue=qualityIssue(manifest,rules,reference)||
    phaseFileIssue(manifest,rules,data.files?.[0]?.name,data.files?.[0]?.content);
  if(issue)throw new DeliveryError(issue);
  if(!manifest.quality)return;
  if(rules.frontendRecheck&&rules.kind==='java'&&manifest.outcome==='completed'&&
      JSON.parse(manifest.evidence).implementation==='rechecked'&&
      (data.checks?.kind!=='java'||data.checks.passed!==true||!data.checks.summary?.trim()||data.checks.missing))
    throw new DeliveryError('同岗原版复验需要本轮全部 Java 仓的节点实测结果');
  for(const item of manifest.quality.items){
    if(item.status==='IMPLEMENTED'){
      if(data.outcome!=='completed'||data.checks&&data.checks.passed!==true||
          rules.kind==='java'&&(data.checks?.kind!=='java'||data.checks.passed!==true))
        throw new DeliveryError('开发步骤须完成本轮代码交付并通过对应节点检查，不能转交失败的测试');
      continue;
    }
    if(item.status!=='RESOLVED')continue;
    if(item.kind==='general'){
      if(!data.files.some(f=>f.content.trim()))throw new DeliveryError('解决问题须提供本轮可核对的非空成果');
    }else if(data.checks?.passed!==true||data.checks.kind!==item.kind){
      throw new DeliveryError('缺少本轮对应类型的节点实测，不能将问题报为已解决');
    }
  }
  data.quality=manifest.quality;
}
