// 引擎只接收受限的 Agent 配置字段。命令从节点现有运维配置引用解析。
export function amendAgent(original, patch, policies = {}) {
  if (patch === undefined) return original;
  const { agentKey, workerKey, name, implementation, maxActive, createIfMissing, commandRef } = patch;
  if (patch.retire === true) {
    if (!/^steer-[1-9]\d{0,18}$/.test(agentKey) || !Object.hasOwn(original.agents, agentKey)) {
      throw new Error('AGENT_MISMATCH');
    }
    const agents = {...original.agents};
    delete agents[agentKey];
    return {...original, agents};
  }
  const token = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,159}$/;
  if (!token.test(agentKey) || !token.test(workerKey) || typeof name !== 'string' || !name.trim() ||
      !Number.isInteger(maxActive) || maxActive < 1 || maxActive > 1000 ||
      !['codex', 'command'].includes(implementation) || typeof createIfMissing !== 'boolean') {
    throw new Error('AGENT_MISMATCH');
  }
  const existing = Object.hasOwn(original.agents, agentKey) ? original.agents[agentKey] : undefined;
  if ((!existing && (!createIfMissing || !/^steer-[1-9]\d{0,18}$/.test(agentKey))) ||
      (existing && existing.use !== implementation &&
        (!createIfMissing || !/^steer-[1-9]\d{0,18}$/.test(agentKey) || !['command','codex'].includes(existing.use)))) {
    throw new Error('AGENT_MISMATCH');
  }
  const agent = {...existing, name, worker:workerKey, use:implementation, maxActive};
  if (implementation === 'codex') {
    delete agent.command;
    const { model, effort } = patch;
    if (model !== undefined) {
      if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(model)) {
        throw new Error('AGENT_MISMATCH');
      }
      agent.model = model;
    }
    if (effort !== undefined) {
      if (!['low','medium','high','xhigh','max','ultra','persistent'].includes(effort) ||
          effort==='persistent' && agent.model!=='gpt-6.3-astra' ||
          effort==='ultra' && agent.model?.endsWith('-luna')) throw new Error('AGENT_MISMATCH');
      agent.effort = effort;
    }
  }
  if (implementation === 'command') {
    delete agent.model;
    delete agent.effort;
  }
  if (implementation === 'command' && (commandRef || existing?.use !== 'command')) {
    if (!commandRef) throw new Error('AGENT_POLICY_UNAVAILABLE');
    const managed = /^policy:(minimax|glm)(?:\/([A-Za-z0-9][A-Za-z0-9._:-]{0,159}))?$/.exec(commandRef ?? '');
    const command = managed
      ? ['/bin/sh','-c','exec node "$AGENT_AUTOLOOP_HOME/plugins/steer-engine-management/' +
        managed[1] + '-cli.mjs" run "$@"','steer-' + managed[1],managed[2] ?? '-', '{cwd}', '{prompt}']
      : Object.hasOwn(policies, commandRef) ? policies[commandRef] : null;
    if (!Array.isArray(command) || command.length === 0 ||
        command.some(part => typeof part !== 'string' || !part.length || part.includes('\0'))) {
      throw new Error('AGENT_POLICY_UNAVAILABLE');
    }
    agent.command = command;
  }
  return {...original, agents:{...original.agents, [agentKey]:agent}};
}
