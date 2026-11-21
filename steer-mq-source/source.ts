import {createHmac, timingSafeEqual} from 'node:crypto';

type Request = {headers: Record<string, string>, body: string, secret: string};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Autoloop 同步来源插件。RocketMQ 长连接由 Ubuntu 适配进程持有。 */
export default function translate({headers, body, secret}: Request) {
  const signature = headers['x-steer-signature'];
  if (!secret || !/^[0-9a-f]{64}$/.test(signature ?? '') || Buffer.byteLength(body) > 4096) {
    throw new Error('invalid envelope');
  }
  const expected = createHmac('sha256', secret).update(body).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw new Error('invalid signature');
  const event = JSON.parse(body);
  if (!event || !['id','mailId','traceId','hubId'].every(k => typeof event[k] === 'string' && uuid.test(event[k]))
      || typeof event.type !== 'string'
      || !(event.type === 'moment.review.verify' || /^mail\.[a-z][a-z0-9.-]{0,45}$/.test(event.type))) {
    throw new Error('invalid event');
  }
  return [{id: event.id, type: event.type, subject: event.mailId, summary: 'Steer 邮件处理项',
    detail: 'traceId=' + event.traceId}];
}
