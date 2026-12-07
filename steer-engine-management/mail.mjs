import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// 邮件业务编号贯穿收信、提问和草稿；路径参数只接受原生整数卡号。
const mailId = /^(?:[1-9][0-9]{0,18}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const source = 'steer-mail';
const draftSource = 'steer-mail-result';
const ruleName = 'steer-mail-triage';

function requireMatch(ok, message) {
  if (!ok) throw new Error(message);
}

// 以原生 run_events 追溯到同一封信。混有其他输入的运行不作为此邮件的证明。
function onlyRun(db, nativeEvent) {
  const rows = db
    .prepare(
      `
    SELECT r.data FROM run_events l JOIN projections r ON r.collection='runs' AND r.key=CAST(l.run_id AS TEXT)
    WHERE l.event_id=? AND (SELECT count(*) FROM run_events a WHERE a.run_id=l.run_id)=1`,
    )
    .all(nativeEvent);
  const runs = rows
    .map((row) => JSON.parse(row.data))
    .filter((r) => r.rule === ruleName && r.finished_at && r.last_result);
  if (runs.length !== 1) return;
  const run = runs[0];
  const config = db
    .prepare("SELECT data FROM projections WHERE collection='config' AND key=?")
    .get(String(run.rules_version));
  const rules = config && JSON.parse(config.data).value;
  const rule = rules?.rules?.find((item) => item.name === ruleName);
  const worker = rules?.agents?.[run.agent]?.worker;
  if (rule?.to !== run.agent || !worker || !rule.channels?.includes(source)) return;
  return { run, workerKey: worker, runId: String(run.id) };
}

function lookup(db, eventId) {
  const native = db
    .prepare('SELECT id FROM events WHERE source=? AND key=? AND subject=? AND type=?')
    .get(source, 'steer-mail-' + eventId, eventId, 'mail.received');
  if (!native) return {};
  const triage = onlyRun(db, native.id);
  if (!triage) return {};
  const cards = db
    .prepare(
      "SELECT data FROM projections WHERE collection='cards' AND json_extract(data,'$.run_id')=? AND json_extract(data,'$.kind')='ask'",
    )
    .all(triage.run.id)
    .map((row) => JSON.parse(row.data));
  requireMatch(cards.length <= 1, '同一封信关联了多项决定');
  const card = cards[0];
  const reply = card?.answer_event && onlyRun(db, card.answer_event);
  if (!reply) return { triage, card };
  requireMatch(
    reply.run.agent === triage.run.agent && reply.workerKey === triage.workerKey,
    '续办 Worker 身份不符',
  );
  const emitted = JSON.parse(reply.run.emitted ?? '[]').map((id) =>
    db.prepare('SELECT source,type,subject,detail FROM events WHERE id=?').get(id),
  );
  const drafts = emitted.filter(
    (e) => e?.source === draftSource && e.type === 'mail.reply.drafted' && e.subject === eventId,
  );
  requireMatch(drafts.length <= 1, '续办产生了多份草稿');
  return { triage, card, reply, draft: drafts[0]?.detail };
}

export function mailHandler({ home, settings, send, sourceKey, channelKey, signal }) {
  requireMatch(sourceKey && channelKey, '邮箱插件缺少本机来源或通道密钥');
  const origin = new URL(JSON.parse(readFileSync(join(home, 'config.json'))).url);
  requireMatch(['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname), '邮箱插件仅访问本机引擎');
  const read = (id) => {
    const db = new DatabaseSync(join(home, 'hub.db'), { readOnly: true });
    try {
      return lookup(db, id);
    } finally {
      db.close();
    }
  };
  async function post(path, key, body) {
    const r = await fetch(new URL(path, origin), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify(body),
    });
    requireMatch(r.ok, '本机邮件操作失败 HTTP ' + r.status);
    return await r.json();
  }
  return async function handle(message, leaf) {
    const { type, operationId: eventId, traceId, payload: p } = message;
    const incoming = type === 'MAIL_RECEIVED' && leaf === 'down/event';
    const answering = type === 'MAIL_ANSWER' && leaf === 'down/command';
    requireMatch(
      (incoming || answering) &&
        message.schemaVersion === 1 &&
        message.tenant === 'steer' &&
        message.engineId === settings.engineId &&
        message.engineEpoch === settings.engineEpoch &&
        uuid.test(traceId) &&
        typeof eventId === 'string' &&
        mailId.test(eventId) &&
        p?.eventId === eventId &&
        Date.parse(message.expiresAt) > Date.now(),
      '邮件信封无效或过期',
    );
    const report = (kind, run, fields) =>
      send(
        kind,
        eventId,
        { eventId, clientId: settings.clientId, runId: run.runId, workerKey: run.workerKey, ...fields },
        traceId,
      );
    if (incoming) {
      requireMatch(
        typeof p.subject === 'string' && typeof p.body === 'string' && typeof p.sender === 'string',
        '邮件字段不完整',
      );
      // 原生协议以字符计长；显式标记超长正文，以免分诊将截断误判为空。
      const detail = Array.from('发件人：' + p.sender + '\n主题：' + p.subject + '\n正文：\n' + p.body);
      const result = await post('/v1/events', sourceKey, {
        id: 'steer-mail-' + eventId,
        type: 'mail.received',
        subject: eventId,
        summary: Array.from(p.subject).slice(0, 200).join(''),
        detail:
          detail.length <= 4000 ? detail.join('') : detail.slice(0, 3980).join('') + '\n（下文已截断）',
      });
      requireMatch(
        result.routed?.length === 1 && result.routed[0] === ruleName,
        '邮件未匹配唯一的分诊规则',
      );
    }
    let { triage, card, reply, draft } = read(eventId);
    if (!triage) return;
    if (!card) {
      if (incoming && ['done', 'nothing'].includes(triage.run.state))
        await report('MAIL_SETTLED', triage, { summary: triage.run.summary });
      return;
    }
    const cardId = String(card.id);
    const options = JSON.parse(card.options);
    if (incoming) {
      if (card.state === 'open')
        await report('MAIL_CARD', triage, {
          cardId,
          version: card.version,
          kind: 'ask',
          title: card.title,
          text: card.text,
          options,
        });
      return;
    }
    requireMatch(
      cardId === p.cardId &&
        typeof p.by === 'string' &&
        p.by.length > 0 &&
        Number.isInteger(p.choice) &&
        p.choice >= 0 &&
        p.choice < options.length,
      '回答与待办不符',
    );
    const ref = 'steer-mail-' + eventId + '-' + cardId;
    if (card.state === 'open') {
      requireMatch(p.version === card.version, '回答的待办版本已更新');
      // 此命令证明平台已保存并展示提问；先登记稳定 ref，再按原生通道约束提交回答。
      await post('/v1/cards/' + cardId + '/delivered', channelKey, { version: card.version, ref });
      await post('/v1/cards/' + cardId + '/answer', channelKey, { choice: p.choice, by: p.by, ref });
      ({ card, reply, draft } = read(eventId));
    }
    requireMatch(card?.choice === p.choice && card.by === p.by, '重复回答与已确认的选择不符');
    if (!reply || !['done', 'nothing'].includes(reply.run.state)) return;
    if (options[p.choice] === '帮我起草回复') {
      requireMatch(
        reply.run.state === 'done' && typeof draft === 'string' && draft.trim(),
        '未收到本次续办的回复草稿',
      );
      await report('MAIL_DRAFT', reply, { cardId, body: draft });
    } else {
      await report('MAIL_SETTLED', reply, { cardId, summary: reply.run.summary });
    }
  };
}
