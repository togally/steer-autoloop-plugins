#!/usr/bin/env bash
# 在安装好的插件目录中运行。凭据只通过终端和子进程环境传递。
set +x
set -euo pipefail
umask 077
cd "$(dirname "$0")"
export AGENT_AUTOLOOP_HOME="${AGENT_AUTOLOOP_HOME:-$HOME/.agent-autoloop}"
if [[ -f "$AGENT_AUTOLOOP_HOME/steer-node/active-profile" ]]; then
  AGENT_AUTOLOOP_HOME="$(cat "$AGENT_AUTOLOOP_HOME/steer-node/active-profile")"
fi
if [[ -d "$AGENT_AUTOLOOP_HOME/.steer-switch" ]]; then
  exec node switch-profile.mjs
fi
dir="$AGENT_AUTOLOOP_HOME/steer-node"
[[ -f "$AGENT_AUTOLOOP_HOME/config.json" && -f "$AGENT_AUTOLOOP_HOME/plugins/steer-engine-management/channel.ts" ]] || { echo '请先初始化 Autoloop 并安装引擎管理插件' >&2; exit 1; }
node -e 'if (+process.versions.node.split(".")[0] < 24) { console.error("需要 Node.js 24 或更高版本"); process.exit(1) }'
node --input-type=module -e "await import('./reporter.mjs')"
action="${1:-menu}"
mode=new
if [[ "$action" == switch && ! -f "$dir/identity.json" ]]; then echo "请先运行 register 接入一个引擎" >&2; exit 1; fi
if [[ -f "$dir/identity.json" ]]; then
  node -e 'const i=require(process.argv[1]); console.log("当前引擎 "+i.engineId+"（"+i.clientId+"）")' "$dir/identity.json"
  choice=1
  if [[ "$action" == switch ]]; then
    choice=2
  elif [[ "$action" == menu ]]; then
    read -r -p '1 继续当前引擎，2 使用另一引擎的接入码 [1]: ' choice </dev/tty
  fi
  case "$choice" in
    2) mode=switch ;;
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
  if [[ "$mode" == switch ]]; then exec node switch-profile.mjs "${args[@]}" </dev/tty; fi
  if [[ "$mode" != new ]]; then args+=("--$mode"); fi
  node enroll.mjs "${args[@]}" </dev/tty
fi
node activate.mjs
