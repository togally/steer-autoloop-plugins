// Hub 可保留上一次启动前的 Worker 投影，不能用旧记录证明此次注册成功。
export function matchesActivation(receipt, channel, startedAt) {
  if (receipt.activationId !== channel.activationId || receipt.error) return false;
  if (channel.mailEnabled === true && receipt.mailReady !== true) return false;
  return !channel.activationWorker || Date.parse(receipt.localWorkerLastSeenAt) >= startedAt;
}
