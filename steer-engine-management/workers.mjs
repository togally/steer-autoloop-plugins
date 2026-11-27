// 引擎本机读取 Autoloop v1.9.2 的报到投影。采样不会写入引擎数据库。
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function observeWorkers(databasePath) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    // 用原生报到时刻保留断线语义；该投影没有机器容量与启动世代。
    return db.prepare(
      "SELECT name AS key, seen_at AS lastSeenAt, NULL AS capacity FROM seen WHERE kind = 'worker' ORDER BY name"
    ).all();
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) {
    console.error('用法：node workers.mjs <引擎 hub.db 路径>');
    process.exitCode = 2;
  } else {
    console.log(JSON.stringify({ workers: observeWorkers(process.argv[2]) }));
  }
}
