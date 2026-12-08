#!/usr/bin/env bash
# 在安装好的插件目录中运行。凭据只通过终端和子进程环境传递。
set +x
set -euo pipefail
umask 077
cd "$(dirname "$0")"
export AGENT_AUTOLOOP_HOME="${AGENT_AUTOLOOP_HOME:-$HOME/.agent-autoloop}"
dir="$AGENT_AUTOLOOP_HOME/steer-node"
[[ -f "$AGENT_AUTOLOOP_HOME/config.json" && -f "$AGENT_AUTOLOOP_HOME/plugins/steer-engine-management/channel.ts" ]] || { echo '请先初始化 Autoloop 并安装引擎管理插件' >&2; exit 1; }
node -e 'if (+process.versions.node.split(".")[0] < 24) { console.error("需要 Node.js 24 或更高版本"); process.exit(1) }'
node --input-type=module -e "await import('./reporter.mjs')"
if [[ -f "$dir/identity.json" ]]; then
  node -e 'const i=require(process.argv[1]); console.log("当前节点已凭码绑定引擎 "+i.engineId+"（"+i.clientId+"），本次继续完成该引擎的接入。")' "$dir/identity.json"
fi
reuse=n
if [[ -f "$dir/identity.json" && -f "$dir/mqtt-credentials.json" ]]; then
  read -r -p '沿用已保存的 MQTT 账号密码？[Y/n] ' reuse </dev/tty
fi
if [[ "$reuse" == [nN] ]]; then
  read -r -p '节点 MQTT 账号: ' STEER_NODE_MQTT_USERNAME </dev/tty
  read -rs -p '节点 MQTT 密码（隐藏）: ' STEER_NODE_MQTT_PASSWORD </dev/tty
  printf '\n'
  [[ -n "${STEER_NODE_MQTT_USERNAME// /}" && -n "${STEER_NODE_MQTT_PASSWORD// /}" ]] || { echo '请输入账号和密码' >&2; exit 1; }
  export STEER_NODE_MQTT_USERNAME STEER_NODE_MQTT_PASSWORD
fi
if [[ ! -f "$dir/identity.json" ]]; then
  read -r -p 'Steer HTTPS 接入地址: ' server </dev/tty
  ca=/etc/ssl/cert.pem
  [[ -f "$ca" ]] || ca=/etc/ssl/certs/ca-certificates.crt
  read -r -p "Broker CA 文件 [$ca]: " path_input </dev/tty
  node enroll.mjs --server "$server" --broker-ca "${path_input:-$ca}" </dev/tty
fi
if [[ "$reuse" == [nN] ]]; then
node --input-type=module <<'JS'
import {readFileSync,writeFileSync,renameSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
const dir = join(process.env.AGENT_AUTOLOOP_HOME,'steer-node');
const {clientId} = JSON.parse(readFileSync(join(dir,'identity.json'),'utf8'));
const tmp = join(dir,'.mqtt-'+randomUUID());
try {
  writeFileSync(tmp,JSON.stringify({clientId,username:process.env.STEER_NODE_MQTT_USERNAME,
    password:process.env.STEER_NODE_MQTT_PASSWORD}),{mode:0o600,flag:'wx'});
  renameSync(tmp,join(dir,'mqtt-credentials.json'));
} finally {rmSync(tmp,{force:true});}
JS
fi
unset STEER_NODE_MQTT_PASSWORD STEER_NODE_MQTT_USERNAME
node activate.mjs
