import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// 邮件业务编号贯穿收信、提问和草稿；路径参数只接受原生整数卡号。
const mailId = /^(?:[1-9][0-9]{0,18}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const source = 'steer-mail';
const draftSource = 'steer-mail-result';
const draftChoices = ['帮我起草回复', '确认按期交付', '提出改期'];
const reschedule = '提出改期';
const success = ['done', 'nothing'];
const missingChannel = { reason: 'CHANNEL_NOT_CONFIGURED' };

function requireMatch(ok, message) {
  if (!ok) throw new Error(message);
}

// 以原生 run_events 追溯到同一封信。混有其他输入的运行不作为此邮件的证明。
function onlyRun(db, nativeEvent, ruleName) {
  const rows = db
    .prepare(
      `
    SELECT r.data,(SELECT count(*) FROM run_events a WHERE a.run_id=l.run_id) AS inputs
    FROM run_events l JOIN projections r ON r.collection='runs' AND r.key=CAST(l.run_id AS TEXT)
    WHERE l.event_id=?`,
    )
    .all(nativeEvent);
  if (rows.length !== 1 || rows[0].inputs !== 1) return;
  const run = JSON.parse(rows[0].data);
  if (run.rule !== ruleName) return;
  const config = db
    .prepare("SELECT data FROM projections WHERE collection='config' AND key=?")
    .get(String(run.rules_version));
  const rules = config && JSON.parse(config.data).value;
  const rule = rules?.rules?.find((item) => item.name === ruleName);
  const worker = rules?.agents?.[run.agent]?.worker;
  if (rule?.to !== run.agent || !worker) return;
  return { run, workerKey: worker, runId: String(run.id), channelAllowed: rule.channels?.includes(source) === true };
}

function lookup(db, eventId) {
  const native = db
    .prepare(`
      SELECT json_extract(data,'$.id') AS id,json_extract(data,'$.routed') AS routed,json_extract(data,'$.paused') AS paused
      FROM projections WHERE collection='events' AND json_extract(data,'$.source')=? AND json_extract(data,'$.key')=?
      AND json_extract(data,'$.subject')=? AND json_extract(data,'$.type')=? AND json_extract(data,'$.sent')=1`)
    .all(source, 'steer-mail-' + eventId, eventId, 'mail.received');
  if (!native.length) return {};
  requireMatch(native.length === 1, '同一封信关联了多个原生收信事件');
  const [event] = native;
  // 使用原生收信当时保存的路由，续办仍沿原规则，不依赖规则名称或当前配置。
  const paused = JSON.parse(event.paused ?? '[]');
  const routed = JSON.parse(event.routed).filter((name) => !paused.includes(name));
  if (routed.length !== 1) return { routed };
  const [ruleName] = routed;
  const triage = onlyRun(db, event.id, ruleName);
  if (!triage) return { routed };
  const cards = db
    .prepare(
      "SELECT data FROM projections WHERE collection='cards' AND json_extract(data,'$.run_id')=? AND json_extract(data,'$.kind')='ask'",
    )
    .all(triage.run.id)
    .map((row) => JSON.parse(row.data));
  requireMatch(cards.length <= 1, '同一封信关联了多项决定');
  const card = cards[0];
  const receipt = card && db.prepare("SELECT data FROM projections WHERE collection='deliveries' AND key=?")
    .get(card.id + ':' + source);
  const delivery = receipt && JSON.parse(receipt.data);
  // fyi 只决定原生提醒是否立即结案。显式关闭通知的卡片不进入邮件待办。
  const notices = db.prepare(
    "SELECT data FROM projections WHERE collection='cards' AND json_extract(data,'$.run_id')=? AND json_extract(data,'$.kind')='notice'",
  ).all(triage.run.id).map((row) => JSON.parse(row.data)).filter((row) => !row.quiet);
  const reply = card?.answer_event && onlyRun(db, card.answer_event, ruleName);
  if (!reply) return { routed, triage, card, notices, delivery };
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
  return { routed, triage, card, notices, delivery, reply, draft: drafts.length === 1 ? drafts[0]?.detail : null };
}

function isCalendarDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000')) return false;
  const instant = new Date(date);
  return Number.isFinite(instant.getTime()) && instant.toISOString().slice(0, 10) === date;
}

export function mailHandler({ home, settings, send, sourceKey, channelKey, signal }) {
  requireMatch(sourceKey, '邮箱插件缺少本机来源密钥');
  const origin = new URL(JSON.parse(readFileSync(join(home, 'config.json'))).url);
  requireMatch(['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname), '邮箱插件仅访问本机引擎');
  const read = (id) => {
    const db = new DatabaseSync(join(home, 'hub.db'), { readOnly: true });
    try {
      db.exec('BEGIN');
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
    const stored = type === 'MAIL_CARD_STORED' && leaf === 'down/command';
    requireMatch(
      (incoming || answering || stored) &&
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
        { eventId, clientId: settings.clientId, ...run && { runId: run.runId, workerKey: run.workerKey }, ...fields },
        traceId,
      );
    if (incoming) requireMatch(
      typeof p.subject === 'string' && typeof p.body === 'string' && typeof p.sender === 'string',
      '邮件字段不完整',
    );
    // 平台重投用真实收信记录读回原结果，已有事件无需再次通过原生入站接口。
    let fact = read(eventId);
    if (incoming && !fact.routed) {
      // 原生协议以字符计长；显式标记超长正文，以免分诊将截断误判为空。
      const detail = Array.from('发件人：' + p.sender + '\n主题：' + p.subject + '\n正文：\n' + p.body);
      await post('/v1/events', sourceKey, {
        id: 'steer-mail-' + eventId,
        type: 'mail.received',
        subject: eventId,
        summary: Array.from(p.subject).slice(0, 200).join(''),
        detail:
          detail.length <= 4000 ? detail.join('') : detail.slice(0, 3980).join('') + '\n（下文已截断）',
      });
      fact = read(eventId);
    }
    if (incoming) {
      if (fact.routed?.length === 0) {
        await report('MAIL_IGNORED');
        return;
      }
      requireMatch(fact.routed?.length === 1, '邮件未匹配唯一的分诊规则');
    }
    let { triage, card, notices, delivery, reply, draft } = fact;
    if (!triage) return;
    const canInteract = triage.channelAllowed && Boolean(channelKey);
    if (incoming) {
      if (!triage.run.finished_at) return;
      if (!success.includes(triage.run.state)) {
        await report('MAIL_FAILED', triage, { reason: 'EXECUTION_STOPPED' });
      } else if (card?.state === 'open') {
        if (!canInteract) return report('MAIL_FAILED', triage, missingChannel);
        await report('MAIL_CARD', triage, {
          cardId: String(card.id),
          version: card.version,
          kind: 'ask',
          title: card.title,
          text: card.text,
          options: JSON.parse(card.options),
        });
      } else if (notices.length === 1) {
        const [notice] = notices;
        await report('MAIL_NOTICE', triage, { title: notice.title, summary: notice.text });
      } else if (notices.length > 1) {
        await report('MAIL_FAILED', triage, { reason: 'INVALID_RESULT' });
      } else {
        await report('MAIL_IGNORED', triage);
      }
      return;
    }
    if (!card) return;
    const cardId = String(card.id);
    const ref = 'steer-mail-' + eventId + '-' + cardId;
    if (stored) {
      requireMatch(cardId === p.cardId && Number.isInteger(p.version) && p.version > 0, '送达与原卡不符');
      if (!canInteract) return report('MAIL_FAILED', triage, { cardId, ...missingChannel });
      if (delivery?.ref !== ref || delivery.version < p.version) {
        requireMatch(card.state === 'open' && p.version === card.version, '送达的待办版本已更新');
        await post('/v1/cards/' + cardId + '/delivered', channelKey, { version: p.version, ref });
        ({ delivery } = read(eventId));
      }
      requireMatch(delivery?.ref === ref && delivery.version >= p.version, '原生通道尚未确认送达');
      await report('MAIL_DELIVERED', triage, { cardId, version: p.version });
      return;
    }
    const options = JSON.parse(card.options);
    requireMatch(
      cardId === p.cardId &&
        uuid.test(p.requestId) &&
        typeof p.by === 'string' &&
        p.by.length > 0 &&
        Number.isInteger(p.choice) &&
        p.choice >= 0 &&
        p.choice < options.length,
      '回答与待办不符',
    );
    const needsDate = options[p.choice] === reschedule;
    requireMatch(needsDate ? isCalendarDate(p.decisionDate) : p.decisionDate == null, '新的交付日期无效');
    const answerFields = { cardId, requestId: p.requestId };
    if (!canInteract) return report('MAIL_FAILED', triage, { ...answerFields, ...missingChannel });
    if (card.state === 'open') {
      requireMatch(p.version === card.version, '回答的待办版本已更新');
      // 回答与送达命令可能交错。原卡仍使用同一送达 ref，兼容旧平台发来的回答。
      if (delivery?.ref !== ref) {
        await post('/v1/cards/' + cardId + '/delivered', channelKey, { version: card.version, ref });
      }
      const decision = { choice: p.choice, by: p.by, ref };
      if (needsDate) decision.text = p.decisionDate;
      await post('/v1/cards/' + cardId + '/answer', channelKey, decision);
      ({ card, reply, draft } = read(eventId));
    }
    requireMatch(
      card?.choice === p.choice && card.by === p.by && (card.answer ?? null) === (p.decisionDate ?? null),
      '重复回答与已确认的选择或日期不符',
    );
    if (!reply?.run.finished_at) {
      await report('MAIL_ANSWERED', triage, answerFields);
      return;
    }
    if (!success.includes(reply.run.state)) {
      await report('MAIL_FAILED', reply, { ...answerFields, reason: 'EXECUTION_STOPPED' });
    } else if (draftChoices.includes(options[p.choice])) {
      if (reply.run.state === 'done' && typeof draft === 'string' && draft.trim()) {
        await report('MAIL_DRAFT', reply, { ...answerFields, body: draft });
      } else {
        await report('MAIL_FAILED', reply, { ...answerFields, reason: 'MISSING_DRAFT' });
      }
    } else {
      await report('MAIL_SETTLED', reply, { ...answerFields, summary: reply.run.summary });
    }
  };
}
