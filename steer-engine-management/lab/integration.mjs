import {validateCases} from './scenarios.mjs';
import {hash} from './files.mjs';

// 交接、导出和批准使用同一组证据，不能把旧轮、部分通过或仅加载首页计为新成果。
export function webEvidence(t,files=t.files){
  const b=t.browser,cases=t.suite?.cases;
  try{validateCases(cases);}catch{return false;}
  return b?.status==='pass'&&b.input===t.inputSeq&&b.digest===hash(JSON.stringify(files))&&
    b.entry===t.project.entry&&t.suite?.input===t.inputSeq&&Array.isArray(cases)&&cases.length>0&&
    b.caseDigest===hash(JSON.stringify(cases))&&Array.isArray(b.runs)&&b.runs.length===cases.length*2&&
    cases.every((c,index)=>[375,1280].every(width=>b.runs.some(r=>r?.index===index&&r.width===width&&
      r.status==='pass'&&r.steps===c.steps.length&&r.storageFault===c.storageFault&&
      (c.steps.some(s=>s.op==='reopen')?r.reopened===true:r.reopened===undefined))));
}
// 仓库是 Git 的保存单位，目标是构建和核验单位。旧任务以仓根为工作目录。
export function targetsFor(repositories=[]){
  return repositories.flatMap(row=>(row.targets??[{tool:row.tool,dir:'.'}]).map(({tool,dir})=>({
    repo:row.path,path:dir==='.'?row.path:row.path+'/'+dir,tool,
    kind:tool?(tool==='docs'?'docs':'code'):row.kind
  })));
}
export function needsPair(plan){
  const targets=targetsFor(plan?.repositories);
  return ['ios','java'].every(tool=>targets.some(target=>target.tool===tool));
}
export const pairContract=[
  '交付 iOS 和 Java 时要跑真实联调。iOS 目标目录提供 tests/Integration.swift，不加入 App target。',
  '首行 // Sources: 后以空格分隔所用的真实客户端 Swift 文件相对路径（含依赖，不能含空格）。',
  '以 swiftc -parse-as-library 编译，用 @main 入口。Java 服务读取 STEER_BIND_HOST、STEER_PORT、STEER_DATA_DIR，',
  '隔离测试时绑定指定回环 HTTP，先输出两行启动信息并刷新输出。客户端第一个参数是本次回环 URL，标准输入是服务的前两行。',
  '用合成数据通过真实客户端操作真实服务，按本单验收场景核对相关行为和返回值，不新增业务动作。',
  '不得另写网络调用替代生产客户端、使用假服务或打印任何秘密。失败时非零退出，不使用禁用的断言。所有断言成立才独立打印一行 STEER_PAIR_OK 并退出 0。',
  '该回环例外不改变产品约定的网络安全要求。'
].join('');
