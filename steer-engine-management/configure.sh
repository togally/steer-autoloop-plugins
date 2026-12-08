#!/usr/bin/env bash
# 在安装好的插件目录中运行。凭据只通过终端和子进程环境传递。
set +x
set -euo pipefail
umask 077
cd "$(dirname "$0")"
export AGENT_AUTOLOOP_HOME="${AGENT_AUTOLOOP_HOME:-$HOME/.agent-autoloop}"
if [[ -z "${STEER_SWITCH_CHILD:-}" ]]; then
  export STEER_PROFILE_ROOT="$AGENT_AUTOLOOP_HOME"
  if [[ -f "$STEER_PROFILE_ROOT/steer-node/active-profile" ]]; then
    AGENT_AUTOLOOP_HOME="$(cat "$STEER_PROFILE_ROOT/steer-node/active-profile")"
  fi
  if [[ -f "$STEER_PROFILE_ROOT/steer-node/pending-profile" ]]; then
    echo '继续上次尚未完成的引擎切换'
    exec node switch-profile.mjs
  fi
fi
dir="$AGENT_AUTOLOOP_HOME/steer-node"
[[ -f "$AGENT_AUTOLOOP_HOME/config.json" && -f "$AGENT_AUTOLOOP_HOME/plugins/steer-engine-management/channel.ts" ]] || { echo '请先初始化 Autoloop 并安装引擎管理插件' >&2; exit 1; }
node -e 'if (+process.versions.node.split(".")[0] < 24) { console.error("需要 Node.js 24 或更高版本"); process.exit(1) }'
node --input-type=module -e "await import('./reporter.mjs')"
mode=new
if [[ -f "$dir/identity.json" ]]; then
  node -e 'const i=require(process.argv[1]); console.log("当前引擎 "+i.engineId+"（"+i.clientId+"）")' "$dir/identity.json"
  choice=1
  if [[ -z "${STEER_SWITCH_CHILD:-}" ]]; then
    read -r -p '1 继续当前引擎，2 使用另一引擎的接入码 [1]: ' choice </dev/tty
  fi
  case "$choice" in
    2) exec node switch-profile.mjs ;;
    1|"") if node -e 'process.exit(require(process.argv[1]).mqtt ? 0 : 1)' "$dir/identity.json"; then mode=resume; else mode=adopt; fi ;;
    *) echo '请选择 1 或 2' >&2; exit 1 ;;
  esac
fi
if [[ "$mode" != resume ]]; then
  read -r -p 'Steer HTTPS 接入地址: ' server </dev/tty
  ca=/etc/ssl/cert.pem
  [[ -f "$ca" ]] || ca=/etc/ssl/certs/ca-certificates.crt
  read -r -p "Broker CA 文件 [$ca]: " path_input </dev/tty
  args=(--server "$server" --broker-ca "${path_input:-$ca}")
  if [[ "$mode" != new ]]; then args+=("--$mode"); fi
  node enroll.mjs "${args[@]}" </dev/tty
fi
node activate.mjs
