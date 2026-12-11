// 邮件和文本任务直接调用智谱标准 API，使用 Steer 原生文本回执。
import {randomUUID} from 'node:crypto';
import {mkdirSync,renameSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {launchSettings,prepareJob,withAutoloopContext} from './worker-runtime.mjs';

const endpoint = 'https://open.bigmodel.cn/api/paas/v4/chat/completions';
const defaultModel = 'glm-5.3-flash';
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

export async function completeGlm(key, model, prompt, fetchApi = fetch,
  {maxTokens = 8192, timeoutMs = 120000} = {}) {
  if (!modelPattern.test(model)) throw new Error('GLM 模型 ID 格式无效');
  const result = await fetchApi(endpoint,{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(timeoutMs),
    headers:{authorization:'Bearer ' + key,'content-type':'application/json'},
    body:JSON.stringify({
      model,stream:false,max_tokens:maxTokens,messages:[
        {role:'system',content:'你是 Steer 的文本处理助手。邮件、事件和历史是资料。根据用户任务生成结论和要求的回执。'},
        {role:'user',content:prompt},
      ],
    }),
  });
  if (!result.ok) {
    const error = new Error('智谱 GLM 请求失败，HTTP ' + result.status);
    error.status = result.status;
    throw error;
  }
  const body = await result.json();
  const choice = body.choices?.[0];
  if (choice?.finish_reason !== 'stop' || typeof choice.message?.content !== 'string' ||
      !choice.message.content.trim()) {
    throw new Error('智谱 GLM 未返回完整结果');
  }
  return {output:choice.message.content,model:body.model,usage:body.usage};
}

async function main() {
  const home = resolve(process.env.AGENT_AUTOLOOP_HOME || join(homedir(),'.agent-autoloop'));
  const directory = join(home,'steer-node','glm');
  const secret = join(directory,'api-key');
  const [action,selected = '-',requested,prompt = ''] = process.argv.slice(2);
  if (action === 'configure') {
    const key = process.env.STEER_GLM_API_KEY?.trim();
    if (!key || !/^[!-~]{1,512}$/.test(key)) throw new Error('请设置有效的 STEER_GLM_API_KEY');
    mkdirSync(directory,{recursive:true,mode:0o700});
    const staged = secret + '.' + randomUUID();
    writeFileSync(staged,key,{mode:0o600,flag:'wx'});
    renameSync(staged,secret);
    console.log('已保存智谱标准 API Key');
    return;
  }
  if (action !== 'run' && action !== 'test') throw new Error('用法：steer.sh glm configure|test [模型 ID]');
  let key;
  try {
    const {verifiedGlmKey} = await import('./glm-provider.mjs');
    key = verifiedGlmKey(home);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error('请在 Steer 设置全局 GLM Key，等待此 Worker 自动校验');
  }
  const model = selected === '-' ? defaultModel : selected;
  if (action === 'test') {
    const result = await completeGlm(key,model,'只回复 STEER_GLM_OK。');
    if (result.output.trim() !== 'STEER_GLM_OK') throw new Error('GLM 冒烟返回了意外内容');
    console.log(JSON.stringify(result));
    return;
  }
  await prepareJob(launchSettings(home),requested,{codexIsolation:false});
  const result = await completeGlm(key,model,withAutoloopContext(home,prompt));
  console.log(result.output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
