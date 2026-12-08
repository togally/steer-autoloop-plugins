import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';

const CHECK_TIMEOUT_MS = 3000;

/** 节点只探测同机引擎，区分请求超时和返回异常。 */
export async function checkEngineHealth(home) {
  try {
    const origin = new URL(JSON.parse(readFileSync(resolve(home,'config.json'),'utf8')).url);
    if (!['http:','https:'].includes(origin.protocol) || !['localhost','127.0.0.1','[::1]'].includes(origin.hostname) ||
        origin.username || origin.password) return 'FAILED';
    const response = await fetch(new URL('/healthz',origin),{
      redirect:'error',signal:AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    return response.ok && (await response.json()).ok === true ? 'HEALTHY' : 'FAILED';
  } catch (error) {
    return error.name === 'TimeoutError' ? 'TIMEOUT' : 'FAILED';
  }
}

/** 同一个当前节点操作最多保留一份有界证据，不把过期或陌生目标的指令传给引擎。 */
export function directedHealthChecks({home,settings,send}) {
  const completed = new Map();
  return async message => {
    const {operationId,traceId} = message;
    const start = Date.parse(message.createdAt), end = Date.parse(message.expiresAt), now = Date.now();
    if (message.schemaVersion !== 1 || message.tenant !== 'steer' || message.engineId !== settings.engineId ||
        message.engineEpoch !== settings.engineEpoch || !/^[1-9]\d{0,18}$/.test(operationId) ||
        !/^[0-9a-f-]{36}$/.test(traceId) || !(start <= now + 30000 && end > now && end > start &&
          end <= start + 61000)) return;
    for (const [id,result] of completed) if (result.end <= now) completed.delete(id);
    let previous = completed.get(operationId);
    if (previous?.trace && previous.trace !== traceId) return;
    if (!previous) {
      const engineHealth = await checkEngineHealth(home);
      previous = {trace:traceId,end,proof:{clientId:settings.clientId,engineHealth,checkedAt:new Date().toISOString()}};
      if (completed.size >= 64) completed.delete(completed.keys().next().value);
      completed.set(operationId,previous);
    }
    await send('SELF_CHECK_RESULT',operationId,previous.proof,traceId);
  };
}
