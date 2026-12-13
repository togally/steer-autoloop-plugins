import test from 'node:test';
import assert from 'node:assert/strict';
import {amendAgent} from '../steer-engine-management/agent-config.mjs';

test('切换不修改旧对象，禁止沿用旧命令或接管本地 Agent',()=>{
  const original={agents:{'steer-1':{use:'command',command:['fixture'],worker:'w'}}};
  const patch={agentKey:'steer-1',workerKey:'w',name:'开发',implementation:'codex',maxActive:1,createIfMissing:true};
  const next=amendAgent(original,patch);
  assert.deepEqual(original.agents['steer-1'].command,['fixture']);
  assert.equal(next.agents['steer-1'].command,undefined);
  assert.throws(()=>amendAgent(original,{...patch,createIfMissing:false}),/AGENT_MISMATCH/);
  assert.throws(()=>amendAgent(next,{...patch,implementation:'command'}),/AGENT_POLICY_UNAVAILABLE/);
});
