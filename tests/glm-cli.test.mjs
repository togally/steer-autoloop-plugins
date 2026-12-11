import assert from 'node:assert/strict';
import test from 'node:test';
import {amendAgent} from '../steer-engine-management/agent-config.mjs';
import {completeGlm} from '../steer-engine-management/glm-cli.mjs';

test('智谱 GLM 使用官方地址及选定模型，保留原生文本回执', async () => {
  const output = '已处理测试邮件\n\n```agent-autoloop\n{"notice":[{"title":"测试"}]}\n```';
  const result = await completeGlm('fixture','glm-5.4','邮件资料',async (url,options) => {
    assert.equal(url,'https://open.bigmodel.cn/api/paas/v4/chat/completions');
    assert.equal(options.headers.authorization,'Bearer fixture');
    assert.equal(options.redirect,'error');
    const request = JSON.parse(options.body);
    assert.equal(request.model,'glm-5.4');
    assert.equal(request.messages[1].content,'邮件资料');
    return Response.json({choices:[{finish_reason:'stop',message:{content:output}}]});
  });
  assert.equal(result.output,output);
  await assert.rejects(completeGlm('fixture','glm-5.4','测试',async () =>
    Response.json({error:{message:'fixture'}},{status:429})),/HTTP 429/);
});

test('同一个命令型 Agent 可以从 MiniMax 切到 GLM', () => {
  const patch = {agentKey:'steer-1',workerKey:'worker',name:'邮件',implementation:'command',
    maxActive:1,createIfMissing:true};
  const initial = amendAgent({agents:{}},{...patch,commandRef:'policy:minimax'});
  const changed = amendAgent(initial,{...patch,commandRef:'policy:glm/glm-5.4'});
  assert.deepEqual(Object.keys(changed.agents),['steer-1']);
  assert.deepEqual(changed.agents['steer-1'].command.slice(3),['steer-glm','glm-5.4','{cwd}','{prompt}']);
});
