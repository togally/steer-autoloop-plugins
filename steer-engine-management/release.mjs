// 只把绑定展开成原生规则。命令、Worker 凭据和本机 Agent 定义始终留在节点。
import { createHash, randomUUID } from 'node:crypto';
import {
  readFileSync,
  writeFileSync,
  renameSync,
  openSync,
  closeSync,
  fsyncSync,
  statSync,
  mkdirSync,
  existsSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

export const digest = (data) => createHash('sha256').update(data).digest('hex');
function check(ok, reason) {
  if (!ok) throw new Error(reason);
}
function atomic(path, data, mode = 0o600) {
  const temp = path + '.' + randomUUID() + '.tmp';
  const fd = openSync(temp, 'wx', mode);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  const dir = openSync(dirname(path), 'r');
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}
function withDB(path, action) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return action(db);
  } finally {
    db.close();
  }
}
function config(db, key = 'rules') {
  const row = db
    .prepare("SELECT data FROM projections WHERE collection='config' AND key=?")
    .get(String(key));
  return row && JSON.parse(row.data);
}
export function inventory(database) {
  return withDB(database, (db) =>
    Object.entries(config(db)?.value?.agents || {}).map(([agentKey, a]) => ({
      agentKey,
      name: a.name,
      workerKey: a.worker,
    })),
  );
}
export function materialize(bytes, bindings, previousNames, parse) {
  const original = JSON.parse(bytes);
  check(Array.isArray(bindings) && bindings.length <= 256, '绑定列表无效');
  const managed = new Set(previousNames),
    names = new Set();
  const rules = original.rules.filter((rule) => !managed.has(rule.name));
  for (const b of bindings) {
    const r = b.rule;
    check(
      /^[1-9]\d{0,18}$/.test(b.bindingId) && r?.name === 'steer-' + b.bindingId && !names.has(r.name),
      '绑定编号或规则名无效',
    );
    check(!rules.some((x) => x.name === r.name), '同名规则已由本机维护');
    check(
      Object.hasOwn(original.agents, b.agentKey) &&
        original.agents[b.agentKey].worker === b.workerKey &&
        r.to === b.agentKey,
      'AGENT_MISMATCH',
    );
    check(
      r.when &&
        Object.hasOwn(original.sources, r.when.source) &&
        Object.keys(r).every((k) =>
          [
            'name',
            'when',
            'to',
            'cwd',
            'prompt',
            'skill',
            'group',
            'parallel',
            'maxActive',
            'tell',
            'resume',
            'title',
          ].includes(k),
        ),
      '规则字段或事件来源无效',
    );
    names.add(r.name);
    rules.push(r);
  }
  const content = JSON.stringify({ ...original, rules }, null, 2) + '\n';
  return { content, parsed: parse(content), names: [...names] };
}
export function releaseHandler({ home, settings, options, parse, engineVersion, send, signal }) {
  const database = join(home, 'hub.db'),
    file = resolve(process.env.AGENT_AUTOLOOP_RULES || join(home, 'rules.json')),
    dir = join(home, 'steer-node');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const journal = join(dir, 'release-state.json');
  let state = existsSync(journal) ? JSON.parse(readFileSync(journal)) : null;
  if (state) check(state.epoch === settings.engineEpoch, '接入身份已改变，请核对本机发布记录');
  state ??= { epoch: settings.engineEpoch, generation: '0', names: [], events: {} };
  function save() {
    atomic(journal, JSON.stringify(state));
  }
  const read = () => withDB(database, (db) => config(db));
  const baseline = () => ({ baseHash: digest(readFileSync(file)), proofSeq: String(read().version) });
  const allowedErrors = new Set([
    'AGENT_MISMATCH',
    'BASELINE_MISMATCH',
    'LOAD_TIMEOUT',
    'ACTIVE_RELEASE_MISMATCH',
    'NO_RULE_MATCH',
    'SOURCE_UNAVAILABLE',
  ]);
  const reasonOf = (error) =>
    allowedErrors.has(error.message) ? error.message : 'INVALID_CONFIGURATION';
  async function report(type, operationId, payload, traceId = operationId) {
    await send(type, operationId, { clientId: settings.clientId, ...payload }, traceId);
  }
  async function apply(p, id, trace) {
    const receipt = (type, more) =>
      report(
        type,
        id,
        {
          releaseId: id,
          kind: 'RULE',
          generation: p.generation,
          baseGeneration: p.baseGeneration,
          candidateHash: p.candidateHash,
          engineVersion,
          ...more,
        },
        trace,
      );
    try {
      check(p.releaseId === id && p.kind === 'RULE', '发布标识不符');
      if (state.last?.id === id) {
        check(
          state.last.hash === p.candidateHash &&
            digest(readFileSync(file)) === state.last.proof.fileHash &&
            String(read().version) === state.last.proof.proofSeq,
          '节点生效配置已经变化',
        );
        return await receipt('CONFIG_LOADED', state.last.proof);
      }
      check(
        String(p.baseGeneration) === state.generation && BigInt(p.generation) > BigInt(state.generation),
        '发布代次冲突',
      );
      const bytes = Buffer.from(p.contentBase64, 'base64');
      check(bytes.length <= 262144 && digest(bytes) === p.candidateHash, '发布摘要不一致');
      if (!state.pending) {
        const before = readFileSync(file);
        check(digest(before) === p.baseHash, 'BASELINE_MISMATCH');
        const { bindings } = JSON.parse(bytes),
          { content, names } = materialize(before, bindings, state.names, parse);
        state.pending = { id, hash: p.candidateHash, before: p.baseHash, content, names, bindings };
        save();
      }
      const job = state.pending;
      check(job.id === id && job.hash === p.candidateHash, '有其他配置待核验');
      const fileHash = digest(job.content),
        current = digest(readFileSync(file));
      check(current === job.before || current === fileHash, 'BASELINE_MISMATCH');
      if (current !== fileHash) atomic(file, job.content, statSync(file).mode & 0o777);
      const shared = { fileHash, observedHash: p.candidateHash, effectiveAt: new Date().toISOString() };
      await receipt('CONFIG_WRITTEN', { ...shared, proofSeq: String(read().version) });
      const expected = parse(job.content);
      for (let i = 0; i < 100 && !signal.aborted; i++) {
        const loaded = read();
        if (isDeepStrictEqual(loaded.value, expected) && digest(readFileSync(file)) === fileHash) {
          const proof = {
            ...shared,
            effectiveAt: new Date().toISOString(),
            proofSeq: String(loaded.version),
          };
          state.last = { id, hash: p.candidateHash, proof, bindings: job.bindings };
          state.generation = String(p.generation);
          state.names = job.names;
          delete state.pending;
          save();
          return await receipt('CONFIG_LOADED', proof);
        }
        await delay(250);
      }
      // 文件已落盘但引擎尚无加载证明。保留操作，下次同编号投递会再次核验。
      // 若始终没有加载证明，平台按超时进入回执核对状态。
      return;
    } catch (e) {
      if (signal.aborted) return;
      await receipt('CONFIG_REJECTED', {
        reason: reasonOf(e),
        ...baseline(),
        effectiveAt: new Date().toISOString(),
      });
    }
  }
  function pruneEvents() {
    // 只清理超过下行报文有效期的已确认事项，离线重启仍可续传其余回执。
    for (const [key, item] of Object.entries(state.events)) {
      if (item.sent && item.completedAt < Date.now() - 86400000) delete state.events[key];
    }
  }
  async function event(p, id, trace) {
    check(
      p.eventId === id && p.sourceId === 'steer-application' && p.eventType === 'application.progress',
      '测试事件来源或类型无效',
    );
    let e = state.events[id];
    if (!e) {
      pruneEvents();
      const active = read();
      check(
        state.last?.id === p.releaseId && String(active.version) === state.last.proof.proofSeq,
        'ACTIVE_RELEASE_MISMATCH',
      );
      const eligible = state.last.bindings.filter(
        (b) => b.rule.when.source === p.sourceId && b.rule.when.types.includes(p.eventType),
      );
      const routes = active.value.rules.filter(
        (r) =>
          r.when?.source === p.sourceId &&
          r.when.types.some(
            (t) =>
              t === '*' ||
              t === p.eventType ||
              (t.endsWith('.*') && p.eventType.startsWith(t.slice(0, -1))),
          ),
      );
      check(
        eligible.length === 1 && routes.length === 1 && routes[0].name === eligible[0].rule.name,
        'NO_RULE_MATCH',
      );
      e = state.events[id] = { id, trace, p, b: eligible[0], version: state.last.proof.proofSeq };
      save();
    }
    if (e.rejection) return await report('EVENT_REJECTED', id, e.rejection, trace);
    if (!e.nativeId) {
      const url = new URL(JSON.parse(readFileSync(join(home, 'config.json'))).url);
      check(
        ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && options.testSourceKey,
        'SOURCE_UNAVAILABLE',
      );
      const res = await fetch(new URL('/v1/events', url), {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        headers: {
          authorization: 'Bearer ' + options.testSourceKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          id: 'steer-' + id,
          type: p.eventType,
          subject: p.applicationId,
          summary: '虚构申请进度核验 ' + p.applicationId,
        }),
      });
      check(res.ok, '引擎未接收测试事件');
      const native = await res.json();
      check(native.routed?.includes(e.b.rule.name), 'NO_RULE_MATCH');
      e.nativeId = String(native.event);
      save();
    }
    await report(
      'EVENT_ACCEPTED',
      id,
      { eventId: id, applicationId: p.applicationId, releaseId: p.releaseId, nativeEventId: e.nativeId },
      trace,
    );
    await pollOne(e);
  }
  async function pollOne(e) {
    if (!e.nativeId) return;
    if (!e.fact) {
      const result = withDB(database, (db) => {
        const rows = db
          .prepare(
            "SELECT r.data FROM projections l JOIN projections r ON r.collection='runs' AND r.key=CAST(json_extract(l.data,'$.run_id') AS TEXT) WHERE l.collection='run_events' AND json_extract(l.data,'$.event_id')=?",
          )
          .all(Number(e.nativeId));
        const run = rows
          .map((x) => JSON.parse(x.data))
          .find((r) => r.rule === e.b.rule.name && r.finished_at);
        if (!run) return;
        const worker = config(db, run.rules_version)?.value?.agents?.[run.agent]?.worker;
        const matches =
          run.last_result &&
          String(run.rules_version) === e.version &&
          run.agent === e.b.agentKey &&
          worker === e.b.workerKey;
        let state = 'FAILED';
        if (matches && run.state === 'done') state = 'DONE';
        if (matches && run.state === 'nothing') state = 'NOTHING';
        return {
          runId: String(run.id),
          workerKey: worker,
          agentKey: run.agent,
          state,
          reason: state === 'FAILED' ? '实际执行结果、规则或 Worker 与发布记录不一致' : null,
        };
      });
      if (!result) return;
      e.fact = result;
      save();
    }
    await report(
      'RUN_FACT',
      e.id,
      {
        eventId: e.id,
        applicationId: e.p.applicationId,
        releaseId: e.p.releaseId,
        nativeEventId: e.nativeId,
        ...e.fact,
      },
      e.trace,
    );
    e.sent = true;
    e.completedAt = Date.now();
    save();
  }
  async function handleEvent(p, id, trace) {
    try {
      await event(p, id, trace);
    } catch (error) {
      if (signal.aborted) return;
      // 临时断线保留原事件编号，重试由原生来源键去重。
      if (error instanceof TypeError || error.name === 'TimeoutError') throw error;
      const rejection = {
        eventId: id,
        releaseId: p.releaseId,
        applicationId: p.applicationId,
        reason: reasonOf(error),
      };
      const item = (state.events[id] ??= { id, trace, p });
      item.rejection = rejection;
      item.sent = true;
      item.completedAt = Date.now();
      save();
      await report('EVENT_REJECTED', id, rejection, trace);
    }
  }
  return {
    baseline: () => report('CONFIG_BASELINE', null, baseline(), randomUUID()),
    handle: async (message, leaf) => {
      const { type, engineId, engineEpoch, operationId: id, payload: p, traceId } = message;
      check(
        message.schemaVersion === 1 &&
          message.tenant === 'steer' &&
          settings.engineId === engineId &&
          settings.engineEpoch === engineEpoch &&
          /^[1-9]\d{0,18}$/.test(id) &&
          Date.parse(message.expiresAt) > Date.now(),
        '下行信封无效或过期',
      );
      if (type === 'APPLY_CONFIG' && leaf === 'down/command') await apply(p, id, traceId);
      else if (type === 'BUSINESS_EVENT' && leaf === 'down/event') await handleEvent(p, id, traceId);
    },
    poll: async () => {
      for (const e of Object.values(state.events))
        if (!e.sent) {
          if (!e.nativeId) await handleEvent(e.p, e.id, e.trace);
          else await pollOne(e);
        }
    },
  };
}
