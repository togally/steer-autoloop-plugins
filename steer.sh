#!/usr/bin/env bash
# Steer 节点操作入口，无参数时先选角色，已有实例也可直接执行维护命令。
set -euo pipefail
umask 077
base="$(cd "$(dirname "$0")" && pwd -P)"
export AGENT_AUTOLOOP_HOME="${AGENT_AUTOLOOP_HOME:-$HOME/.agent-autoloop}"
active="$AGENT_AUTOLOOP_HOME"
if [[ -f "$active/steer-node/active-profile" ]]; then active="$(cat "$active/steer-node/active-profile")"; fi
if [[ -d "$active" ]]; then active="$(cd "$active" && pwd -P)"; fi
plugin="$active/plugins/steer-engine-management"
usage() { echo '用法：./steer.sh [setup-engine | setup-worker | setup-both | upgrade | check-recovery | install | runtime | github | minimax | glm | create | register | switch | status | help]'; }
action="${1:-menu}"
if [[ "$action" == menu ]]; then
  printf '%s\n' '1 安装引擎' '2 安装 Worker' '3 同机安装引擎和 Worker' '4 查看状态' \
    '5 升级现有节点' '6 本机接入另一引擎（仅限已注册的引擎节点）' '0 退出'
  printf '请选择 [0-6]: '
  read -r choice || exit 1
  case "$choice" in
    1) action=setup-engine ;;
    2) action=setup-worker ;;
    3) action=setup-both ;;
    4) action=status ;;
    5) action=upgrade ;;
    6) action=switch ;;
    0) exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
fi
case "$action" in
  help|--help|-h) usage; exit ;;
  github)
    [[ -d "$active/steer-node" ]] || { echo '请先安装 Worker。' >&2; exit 1; }
    unset GH_TOKEN GITHUB_TOKEN
    case "${2:-gh}" in
      gh)
        command -v gh >/dev/null || { echo '请安装 GitHub CLI 或选择 github ssh。' >&2; exit 1; }
        if ! gh api --hostname github.com user --jq .login >/dev/null 2>&1; then
          gh auth login --hostname github.com --web --git-protocol https
        fi ;;
      ssh) ;;
      status) exec node "$base/steer-engine-management/github-account.mjs" "$active" ;;
      *) echo '用法 ./steer.sh github [gh | ssh | status]' >&2; exit 2 ;;
    esac
    exec node "$base/steer-engine-management/github-account.mjs" "$active" "${2:-gh}" ;;
  setup-engine|setup-worker|setup-both)
    AGENT_AUTOLOOP_HOME="$active" exec bash "$base/scripts/install-node.sh" "${action#setup-}" ;;
  upgrade|check-recovery) ;;
  install|1) action=install ;;
  runtime|6) action=runtime ;;
  minimax|glm) shift ;;
  create|5) exec python3 "$base/scripts/create-engine.py" ;;
  register|2) action=register ;;
  switch|3) action=switch ;;
  status|4) action=status ;;
  *) usage >&2; exit 2 ;;
esac
if [[ -x "$active/steer-tools/node/bin/node" ]]; then export PATH="$active/steer-tools/node/bin:$PATH"; fi
node -e 'if (+process.versions.node.split(".")[0] < 24) { console.error("需要 Node.js 24 或更高版本"); process.exit(1) }'
if [[ "$action" == check-recovery ]]; then
  exec node "$base/scripts/check-recovery.mjs" "$plugin"
fi
if [[ "$action" == upgrade ]]; then
  AGENT_AUTOLOOP_HOME="$active" exec bash "$base/scripts/upgrade-node.sh"
fi
if [[ "$action" == minimax || "$action" == glm ]]; then
  AGENT_AUTOLOOP_HOME="$active" exec node "$base/steer-engine-management/$action-cli.mjs" "$@"
fi
if [[ "$action" == runtime ]]; then
  export AGENT_AUTOLOOP_HOME="$active"
  exec node "$base/steer-engine-management/install-worker-runtime.mjs"
fi
[[ -f "$active/app/bin/agent-autoloop.ts" ]] || { echo '请先安装 Autoloop' >&2; exit 1; }
if [[ "$action" == install ]]; then
  src="$base/steer-engine-management"
  mkdir -p "$active/plugins"
  if [[ -d "$plugin/node_modules" ]] && diff -qr -x node_modules "$src" "$plugin" >/dev/null &&
     (cd "$plugin" && node --input-type=module -e "await import('./reporter.mjs')" >/dev/null 2>&1); then
    node "$base/scripts/check-recovery.mjs" "$plugin"
    echo '引擎管理插件已是当前版本'; exit
  fi
  staging="$(mktemp -d "$active/.steer-install-XXXXXX")"
  mkdir "$staging/new"
  (cd "$src" && tar --exclude='./node_modules' -cf - .) | (cd "$staging/new" && tar -xf -)
  (cd "$staging/new" && npm ci --omit=dev && node --input-type=module -e "await import('./reporter.mjs')")
  # 在替换原插件之前，直接验证待安装目录内的交付与交接代码。
  node "$base/scripts/check-recovery.mjs" "$staging/new"
  if [[ -e "$plugin" ]]; then mv "$plugin" "$staging/previous"; fi
  if ! mv "$staging/new" "$plugin"; then
    if [[ -d "$staging/previous" ]]; then mv "$staging/previous" "$plugin"; fi
    exit 1
  fi
  echo '插件已安装。首次接入使用 register，本机改接另一引擎使用 switch。'
elif [[ "$action" == status ]]; then
  if [[ -f "$plugin/worker-enroll.mjs" && -f "$active/config.json" ]] &&
     node -e 'process.exit(require(process.argv[1]).steerMqtt ? 0 : 1)' "$active/config.json"; then
    AGENT_AUTOLOOP_HOME="$active" exec node "$plugin/worker-enroll.mjs" --status
  fi
  STEER_STATUS_HOME="$active" node --input-type=module <<'JS'
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
const home = process.env.STEER_STATUS_HOME;
const read = name => JSON.parse(readFileSync(join(home,'steer-node',name)));
console.log('实例目录 '+home);
if (!existsSync(join(home,'steer-node/identity.json'))) { console.log('尚未注册'); process.exit(0); }
const id = read('identity.json');
console.log('引擎 '+id.engineId+'，客户端 '+id.clientId);
if (existsSync(join(home,'steer-node/activation.json'))) {
  const ack = read('activation.json');
  if (ack.clientId === id.clientId) {
    if (ack.error) console.log(ack.error);
    else {
      const stale = Date.now() - Date.parse(ack.reportedAt) > 90000;
      console.log((stale ? '上报已超过 90 秒，检查节点服务。' : '')+'最近 MQTT 回执 '+ack.reportedAt);
      if (ack.mailReady === true) console.log('原生邮箱能力已就绪');
      else if (ack.mailError) console.log(ack.mailError);
      if (ack.localWorkerLastSeenAt) console.log('本机 Worker 最近报到 '+ack.localWorkerLastSeenAt);
    }
  }
}
JS
else
  [[ -f "$plugin/configure.sh" ]] || { echo '请先运行 ./steer.sh install' >&2; exit 1; }
  exec bash "$plugin/configure.sh" "$action"
fi
