import test from 'node:test';
import assert from 'node:assert/strict';
import {matchesActivation} from '../steer-engine-management/activation-receipt.mjs';

test('引擎已上报时仍须等待配置的本机 Worker 在本次启动后报到', () => {
  const now = Date.now();
  const channel = {activationId:'new',activationWorker:'mac'};
  const receipt = {activationId:'new',workers:1};
  assert.equal(matchesActivation(receipt,channel,now),false);
  assert.equal(matchesActivation({...receipt,localWorkerLastSeenAt:new Date(now-1).toISOString()},channel,now),false);
  assert.equal(matchesActivation({...receipt,localWorkerLastSeenAt:new Date(now).toISOString()},channel,now),true);
  assert.equal(matchesActivation(receipt,{activationId:'new'},now),true);
  assert.equal(matchesActivation(receipt,{activationId:'previous'},now),false);
});

test('已启用邮箱的引擎须等原生规则与凭据的回执',()=>{
  const channel = {activationId:'new',mailEnabled:true};
  const receipt = {activationId:'new',workers:0};
  assert.equal(matchesActivation(receipt,channel,Date.now()),false);
  assert.equal(matchesActivation({...receipt,mailReady:true},channel,Date.now()),true);
});
