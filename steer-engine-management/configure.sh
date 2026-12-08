#!/usr/bin/env bash
# 在安装好的插件目录中运行。凭据只通过终端和子进程环境传递。
set +x
set -euo pipefail
umask 077
cd "$(dirname "$0")"
export AGENT_AUTOLOOP_HOME="${AGENT_AUTOLOOP_HOME:-$HOME/.agent-autoloop}"
dir="$AGENT_AUTOLOOP_HOME/steer-node"
read -r -p '节点 MQTT 账号: ' STEER_NODE_MQTT_USERNAME </dev/tty
read -rs -p '节点 MQTT 密码（隐藏）: ' STEER_NODE_MQTT_PASSWORD </dev/tty
printf '\n'
[[ -n "${STEER_NODE_MQTT_USERNAME// /}" && -n "${STEER_NODE_MQTT_PASSWORD// /}" ]] || { echo '请输入账号和密码' >&2; exit 1; }
export STEER_NODE_MQTT_USERNAME STEER_NODE_MQTT_PASSWORD
if [[ ! -f "$dir/identity.json" ]]; then
  read -r -p 'Steer HTTPS 接入地址: ' server </dev/tty
  ca=/etc/ssl/cert.pem
  [[ -f "$ca" ]] || ca=/etc/ssl/certs/ca-certificates.crt
  read -r -p "Broker CA 文件 [$ca]: " path_input </dev/tty
  node enroll.mjs --server "$server" --broker-ca "${path_input:-$ca}" </dev/tty
fi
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
console.log('已保存节点 '+clientId+' 的 MQTT 配置。启动或重启此实例的引擎管理插件，首次上报后请在 Steer 查看在线状态。');
JS
