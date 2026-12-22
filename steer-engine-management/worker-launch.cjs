// Keep product-specific launch constraints in the management plugin.
module.exports = function launchPolicy(agent, adapter, runtimeInstalled) {
  const isolated = agent.use === 'codex' && runtimeInstalled;
  if (process.platform === 'win32' && !isolated) throw new Error('此 Windows Worker 仅支持隔离 Codex 执行器');
  if (isolated && !adapter.launchCwd) throw new Error('Steer Codex 隔离运行器未加载');
  const managed = agent.use === 'command' && ['steer-minimax', 'steer-glm'].includes(agent.command?.[3]);
  return {
    managed,
    direct: isolated || managed,
    logPrefix: isolated ? 'Codex 派单 ' : null,
  };
};
