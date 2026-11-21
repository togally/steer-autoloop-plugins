import assert from 'node:assert/strict';
import {createHmac, randomUUID} from 'node:crypto';
import test from 'node:test';
import translate from '../steer-mq-source/source.ts';

const secret = randomUUID();
function fixture(type) {
  const envelope = {id:randomUUID(),hubId:randomUUID(),mailId:randomUUID(),traceId:randomUUID(),type};
  const body = JSON.stringify(envelope);
  const headers = {'x-steer-signature':createHmac('sha256',secret).update(body).digest('hex')};
  return {body,headers,secret};
}

test('签名信封生成稳定事件并忽略不属于业务字段的内容',()=>{
  const request=fixture('mail.feedback');
  const [event]=translate(request);
  assert.deepEqual(translate(request),[event]);
  assert.equal(event.id,JSON.parse(request.body).id);
  assert.equal(event.subject,JSON.parse(request.body).mailId);
});

test('正文篡改、摘要伪造或签名缺失均不能通过来源验签',()=>{
  const request=fixture('mail.feedback');
  for(const input of [{...request,body:request.body+' '},{...request,headers:{}},{...request,secret:''}]){
    assert.throws(()=>translate(input));
  }
});

test('签名正确也不能把邮件直接提升为已核实的新审核问题',()=>{
  assert.throws(()=>translate(fixture('moment.review.needs-triage')));
  assert.equal(translate(fixture('moment.review.verify'))[0].type,'moment.review.verify');
});
