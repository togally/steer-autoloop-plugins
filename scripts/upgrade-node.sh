#!/usr/bin/env bash
# 沿用当前实例身份，刷新插件和执行入口，无需重新登记。
set -euo pipefail
umask 077
base="$(cd "$(dirname "$0")/.." && pwd -P)"
home="$AGENT_AUTOLOOP_HOME"
node_dir="$home/steer-node"
plugin="$home/plugins/steer-engine-management"

if [[ ! -f "$home/app/bin/agent-autoloop.ts" || ! -f "$home/config.json" ]]; then
  echo '未找到已接入的 Steer 节点。首次使用请选择相应的安装角色。' >&2
  exit 1
fi
role=$(node -e '
  const {hub,worker,steerMqtt} = require(process.argv[1]);
  const fs = require("node:fs");
  if (hub && fs.existsSync(process.argv[2])) console.log(worker ? "both" : "engine");
  else if (!hub && worker && steerMqtt) console.log("worker");
  else process.exit(1);
' "$home/config.json" "$node_dir/identity.json") || {
  echo '未找到正式引擎或 Worker 身份，请核对当前实例目录。' >&2
  exit 1
}
mkdir -p "$node_dir"
lock="$node_dir/upgrade.lock"
if ! mkdir "$lock" 2>/dev/null; then
  echo '此实例已在升级。请在当前升级完成后重试。' >&2
  exit 1
fi
trap 'rmdir "$lock"' EXIT
# 先锁住接单，再等正在进行的长轮询退出。检查准备标记必须早于 entry，避免刚落盘时漏查。
if [[ "$role" != engine ]]; then
  shopt -s nullglob
  pid=""
  if [[ -e "$home/up.pid" ]]; then
    pid=$(cat "$home/up.pid")
    [[ "$pid" =~ ^[1-9][0-9]*$ ]] || { echo '不能确认 Worker 进程，已停止升级。' >&2; exit 1; }
  fi
  for ((n=0; n<=65; n++)); do
    preparing=("$node_dir/worker-preparing/$pid"-*.json)
    entries=("$home"/worker/runs/*/entry.json)
    if (( ${#entries[@]} )); then
      echo 'Worker 仍有任务执行，已停止升级。' >&2
      exit 1
    fi
    (( ${#preparing[@]} )) || break
    (( n < 65 )) || { echo 'Worker 正在准备派单，已停止升级。' >&2; exit 1; }
    sleep 1
  done
  [[ "$pid" == "$(cat "$home/up.pid" 2>/dev/null || true)" ]] ||
    { echo 'Worker 进程变更，已停止升级。' >&2; exit 1; }
fi
# 安装模式由已保存的 Worker 配置决定，终端中留存的安装变量不参与升级。
unset STEER_WORKER_RUNTIME
printf '升级 Steer 节点（%s）%s\n' "$role" "$home"
if [[ "$role" != engine ]] && ! bash "$base/steer.sh" minimax upgrade; then
  printf '%s\n' 'MiniMax Code 暂未更新，Worker 启动后会自动重试。' >&2
fi
bash "$base/steer.sh" install
bash "$base/steer.sh" runtime
node "$plugin/start-service.mjs"
if [[ "$role" == worker ]]; then
  node "$plugin/worker-enroll.mjs" --wait 75
else
  bash "$base/steer.sh" status
fi
echo 'Steer 节点升级完成。'
