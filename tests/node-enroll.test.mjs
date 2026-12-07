import assert from 'node:assert/strict';
import test from 'node:test';
import {enroll} from '../steer-engine-management/enroll.mjs';

test('提交接入码前拒绝明文、夹带凭据及含路径的接入地址',async () => {
  for (const server of ['http://example.org','https://alice:password@example.org','https://example.org/proxy']) {
    await assert.rejects(enroll({server,code:'unused'}),/HTTPS 接入地址/);
  }
});
test('空接入码在创建密钥前给出提示',async () => {
  await assert.rejects(enroll({server:'https://example.org',code:''}),/接入码/);
});
