// 仅支持与节点同机、同系统身份的专用 Worker。允许运营配置限制可访问的根目录。
import { accessSync, constants, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {windowsPath,plainDirectory,portablePath} from './windows-worker.mjs';
import { observeWorkers } from './workers.mjs';

function contains(root, path) {
  const child = relative(root, path);
  return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep));
}

function candidate(path, roots, userHome) {
  if (process.platform==='win32' && !windowsPath(path)) return null;
  if (typeof path !== 'string' || path.length > 1024 || /[\x00-\x1f\x7f]/.test(path) ||
      (!isAbsolute(path) && !path.startsWith('~/')) || path.split('/').includes('..')) return null;
  const absolute = path.startsWith('~/') ? resolve(userHome, path.slice(2)) : resolve(path);
  const root = roots.find(entry => contains(entry, absolute));
  return root === undefined ? null : {root, absolute};
}

function inspect(path, roots, userHome, create) {
  const target = candidate(path, roots, userHome);
  if (!target) return {result:'DENIED'};
  try {
    const windows=process.platform==='win32';
    const canonicalPath=windows ? portablePath(target.absolute,userHome) : target.absolute;
    if (!canonicalPath || (windows && !plainDirectory(target.root))) return {result:'DENIED'};
    if (realpathSync(target.root) !== target.root || !lstatSync(target.root).isDirectory()) return {result:'DENIED'};
    const parts = relative(target.root, target.absolute).split(sep).filter(Boolean);
    let current = target.root;
    for (const part of parts) {
      current = join(current, part);
      try {
        if (!lstatSync(current).isDirectory()) return {result:'DENIED'};
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (!create) return {result:'MISSING', canonicalPath};
        mkdirSync(current, {mode:0o700});
      }
      if (realpathSync(current) !== current) return {result:'DENIED'};
    }
    accessSync(current, constants.R_OK | constants.W_OK | constants.X_OK);
    return {result:create ? 'CREATED' : 'AVAILABLE', canonicalPath};
  } catch (error) {
    if (!['EACCES','EPERM','ENOENT','ELOOP','ENOTDIR','EEXIST','EROFS'].includes(error.code)) throw error;
    return {result:'DENIED'};
  }
}

/** 本机或独立远端 Worker 均在自己的系统账号和允许目录下处理请求。 */
export function workerDirectoryExecutor({home, settings, worker, roots, workerHome = homedir(), available = () => true}) {
  const approved = (Array.isArray(roots) ? roots : [])
    .filter(path => typeof path === 'string' && isAbsolute(path) && path !== '/').map(path => resolve(path));
  const journalDir = join(home, 'steer-node');
  mkdirSync(journalDir, {recursive:true, mode:0o700});
  const journal = join(journalDir, 'worker-directories.db');
  return function execute(message) {
    const { operationId, traceId, payload } = message;
    const created = Date.parse(message.createdAt), expires = Date.parse(message.expiresAt);
    const now = Date.now();
    if (message.schemaVersion !== 1 || message.tenant !== 'steer' || message.engineId !== settings.engineId ||
        message.engineEpoch !== settings.engineEpoch || !/^[1-9]\d{0,18}$/.test(operationId) ||
        !/^[0-9a-f-]{36}$/.test(traceId) || !(created <= now + 30000 && expires > now && expires > created &&
          expires <= created + 121000) || !['CHECK','CREATE'].includes(payload?.op) ||
        typeof payload.workerKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,159}$/.test(payload.workerKey)) return;
    const db = new DatabaseSync(journal);
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS receipts (
        epoch TEXT NOT NULL, id TEXT NOT NULL, trace TEXT NOT NULL, request TEXT NOT NULL,
        result TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(epoch, id)
      )`);
      db.prepare('DELETE FROM receipts WHERE expires_at < ?').run(now);
      const previous = db.prepare('SELECT trace, request, result FROM receipts WHERE epoch=? AND id=?')
        .get(settings.engineEpoch, operationId);
      const request = JSON.stringify([payload.op, payload.workerKey, payload.cwd, payload.checkOperationId ?? null]);
      if (previous) {
        if (previous.trace !== traceId || previous.request !== request) return;
        return JSON.parse(previous.result);
      }
      const finding = findResult(db);
      const receipt = {op:payload.op, workerKey:payload.workerKey, checkedAt:new Date(now).toISOString(), ...finding};
      db.prepare('INSERT INTO receipts VALUES (?, ?, ?, ?, ?, ?)')
        .run(settings.engineEpoch, operationId, traceId, request, JSON.stringify(receipt), expires + 300000);
      return receipt;
    } finally {
      db.close();
    }

    function findResult(db) {
      if (payload.workerKey !== worker || !approved.length) return {result:'UNSUPPORTED'};
      if (!available(worker)) return {result:'OFFLINE'};
      if (payload.op === 'CREATE' && !missingEvidence(db, settings.engineEpoch, payload)) return {result:'DENIED'};
      return inspect(payload.cwd, approved, workerHome, payload.op === 'CREATE');
    }
  };
}

function missingEvidence(db, epoch, payload) {
  if (!/^[1-9]\d{0,18}$/.test(payload.checkOperationId)) return false;
  const prior = db.prepare('SELECT request, result FROM receipts WHERE epoch=? AND id=?')
    .get(epoch, payload.checkOperationId);
  return prior?.request === JSON.stringify(['CHECK', payload.workerKey, payload.cwd, null]) &&
    JSON.parse(prior.result).result === 'MISSING' && Date.parse(JSON.parse(prior.result).checkedAt) >= Date.now() - 300000;
}

/** 本机 Worker 还须有原生引擎的近期报到。 */
export function workerSeen(home, worker) {
  const row = observeWorkers(join(home, 'hub.db')).find(candidate => candidate.key === worker);
  return Boolean(row && Date.parse(row.lastSeenAt) > Date.now() - 180000);
}

export function workerDirectoryHandler({home, settings, send, localWorker, roots, workerHome = homedir()}) {
  const execute = workerDirectoryExecutor({
    home, settings, worker:localWorker, roots, workerHome, available:worker => workerSeen(home, worker),
  });
  return async function handle(message) {
    const receipt = execute(message);
    if (receipt) {
      await send('WORKER_DIRECTORY_RESULT', message.operationId, {clientId:settings.clientId, ...receipt}, message.traceId);
    }
  };
}
