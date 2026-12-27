#!/usr/bin/env bash
# 准备依赖与固定版本 Autoloop，再按所选角色接入当前用户的同一个实例。
set +x
set -euo pipefail
umask 077

role="$1"
base="$(cd "$(dirname "$0")/.." && pwd -P)"
active="$AGENT_AUTOLOOP_HOME"
platform="$(uname -s)"
upstream='https://github.com/KKKKhazix/agent-autoloop.git'
autoloop_revision=bfa6d79d09ab60c410337ffe579de8475edb721d
node_version=v24.22.3

die() { printf '%s\n' "$1" >&2; exit 1; }

install_system_packages() {
  local manager="$1"
  shift
  local admin=()
  if [[ "$manager" != brew && "$EUID" != 0 ]]; then
    command -v sudo >/dev/null || die '安装系统依赖需要 sudo，或由系统管理员先安装。'
    admin=(sudo)
  fi
  case "$manager" in
    apt-get) "${admin[@]}" apt-get update && "${admin[@]}" apt-get install -y "$@" ;;
    dnf) "${admin[@]}" dnf install -y "$@" ;;
    brew) brew install "$@" ;;
  esac
}

ensure_system_tools() {
  local manager= tools=() executable
  case "$platform" in
    Darwin)
      if ! command -v brew >/dev/null; then
        if [[ -x /opt/homebrew/bin/brew ]]; then export PATH="/opt/homebrew/bin:$PATH"; fi
        if [[ -x /usr/local/bin/brew ]]; then export PATH="/usr/local/bin:$PATH"; fi
      fi
      manager=brew
      ;;
    Linux)
      if command -v apt-get >/dev/null; then manager=apt-get
      elif command -v dnf >/dev/null; then manager=dnf; fi
      ;;
    *) die '安装支持 macOS 和 Linux。' ;;
  esac
  for executable in git curl openssl tar; do
    if ! command -v "$executable" >/dev/null; then tools+=("$executable"); fi
  done
  if [[ "$platform" == Darwin ]] && ! git --version >/dev/null 2>&1; then
    if command -v brew >/dev/null; then tools+=(git)
    else
      xcode-select --install || true
      die '已请求安装 macOS 命令行工具。完成系统弹窗后重新运行。'
    fi
  fi
  if [[ "$platform" == Linux && "$role" != engine && ! -x /usr/bin/bwrap && ! -x /bin/bwrap ]]; then
    tools+=(bubblewrap)
  fi
  if ((${#tools[@]})); then
    [[ -n "$manager" ]] && command -v "$manager" >/dev/null || die "请通过系统包管理器补齐：${tools[*]}"
    if [[ "$manager" != brew ]]; then tools+=(ca-certificates); fi
    install_system_packages "$manager" "${tools[@]}"
  fi
}

ensure_node() {
  local tools="$active/steer-tools"
  if [[ -x "$tools/node/bin/node" ]]; then export PATH="$tools/node/bin:$PATH"; fi
  if command -v npm >/dev/null && node -e 'process.exit(+process.versions.node.split(".")[0] >= 24 ? 0 : 1)' 2>/dev/null; then
    return
  fi
  local target sha staging archive
  case "$platform/$(uname -m)" in
    Darwin/arm64) target=darwin-arm64; sha=ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd ;;
    Darwin/x86_64) target=darwin-x64; sha=977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7 ;;
    Linux/aarch64|Linux/arm64) target=linux-arm64; sha=261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8 ;;
    Linux/x86_64) target=linux-x64; sha=061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2 ;;
    *) die '此架构需要先安装 Node.js 24 和 npm。' ;;
  esac
  mkdir -p "$tools"
  staging="$(mktemp -d "$tools/.node-XXXXXX")"
  archive="node-$node_version-$target.tar.gz"
  (
    trap 'rm -rf -- "$staging"' EXIT
    curl -fsSL --retry 2 "https://nodejs.org/dist/$node_version/$archive" -o "$staging/$archive"
    [[ "$(openssl dgst -sha256 "$staging/$archive" | awk '{print $NF}')" == "$sha" ]] || die 'Node.js 下载校验失败。'
    tar -xzf "$staging/$archive" -C "$staging"
    [[ ! -e "$tools/node" ]] || die '本地 Node.js 工具目录已存在但无法运行。'
    mv "$staging/node-$node_version-$target" "$tools/node"
  )
  export PATH="$tools/node/bin:$PATH"
  node --version
}

ensure_autoloop() {
  local app="$active/app" staging source
  if [[ -n "${STEER_AUTOLOOP_APP_HOME:-}" ]]; then
    source="$(cd "$STEER_AUTOLOOP_APP_HOME" && pwd -P)"
    [[ -f "$source/bin/agent-autoloop.ts" && "$(git -C "$source" rev-parse HEAD 2>/dev/null)" == "$autoloop_revision" ]] ||
      die '指定的 Autoloop 源码须为 Steer 支持的 v1.9.2。'
    if [[ -e "$app" || -L "$app" ]]; then
      [[ "$(cd "$app" && pwd -P)" == "$source" ]] || die '实例 app 已指向其他源码，已保留原设置。'
    else
      ln -s "$source" "$app"
    fi
    export STEER_AUTOLOOP_APP_HOME="$source"
  fi
  if [[ -e "$app" ]]; then
    [[ -f "$app/bin/agent-autoloop.ts" && "$(git -C "$app" rev-parse HEAD 2>/dev/null)" == "$autoloop_revision" ]] ||
      die '已有 Autoloop 实例与 Steer 支持的 v1.9.2 不一致，已保留原实例。'
    return
  fi
  staging="$(mktemp -d "$active/.steer-autoloop-XXXXXX")"
  source="${AGENT_AUTOLOOP_REPO:-$upstream}"
  (
    trap 'rm -rf -- "$staging"' EXIT
    git init -q "$staging/app"
    git -C "$staging/app" remote add origin "$source"
    git -C "$staging/app" fetch --quiet --depth 1 origin "$autoloop_revision"
    git -C "$staging/app" -c advice.detachedHead=false checkout --quiet --detach "$autoloop_revision"
    [[ -f "$staging/app/bin/agent-autoloop.ts" ]] || die 'Autoloop 下载不完整。'
    mv "$staging/app" "$app"
  )
}

ensure_codex() {
  local tools="$active/steer-tools" previous="$active/steer-node/worker-runtime.json"
  if [[ -f "$previous" ]]; then
    STEER_CODEX_BIN="${STEER_CODEX_BIN:-$(node -p 'require(process.argv[1]).codex ?? ""' "$previous")}"
    STEER_CODEX_HOME="${STEER_CODEX_HOME:-$(node -p 'require(process.argv[1]).codexHome ?? ""' "$previous")}"
  fi
  STEER_CODEX_BIN="${STEER_CODEX_BIN:-$(command -v codex || true)}"
  if [[ -z "$STEER_CODEX_BIN" ]]; then
    if [[ ! -x "$tools/node_modules/.bin/codex" ]]; then npm install --prefix "$tools" --omit=dev @openai/codex; fi
    STEER_CODEX_BIN="$tools/node_modules/.bin/codex"
  fi
  [[ -x "$STEER_CODEX_BIN" ]] || die '找不到指定的 Codex。'
  export STEER_CODEX_BIN
  export STEER_CODEX_HOME="${STEER_CODEX_HOME:-${CODEX_HOME:-$HOME/.codex}}"
  if CODEX_HOME="$STEER_CODEX_HOME" "$STEER_CODEX_BIN" login status >/dev/null 2>&1; then return; fi
  if ! (: </dev/tty) 2>/dev/null; then die 'Codex 尚未授权，请在 Worker 的交互终端完成 Codex 登录后重新运行。'; fi
  echo '请按 Codex 显示的地址和设备码完成本人登录。已有授权时不会走这一步。'
  CODEX_HOME="$STEER_CODEX_HOME" "$STEER_CODEX_BIN" login --device-auth </dev/tty
  CODEX_HOME="$STEER_CODEX_HOME" "$STEER_CODEX_BIN" login status >/dev/null 2>&1 || die 'Codex 授权尚未完成。'
}

native_running() {
  node --input-type=module -e 'const {pathToFileURL}=await import("node:url");
    const service=await import(pathToFileURL(process.argv[1]).href);process.exit(service.runningUp() === null ? 1 : 0)' \
    "$active/app/host/service.ts"
}

mkdir -p "$active"
active="$(cd "$active" && pwd -P)"
export AGENT_AUTOLOOP_HOME="$active"
ensure_system_tools
ensure_node
ensure_autoloop
if [[ "$role" != engine ]]; then
  previous_runtime="$active/steer-node/worker-runtime.json"
  if [[ -z "${STEER_WORKER_RUNTIME:-}" && -f "$previous_runtime" ]]; then
    STEER_WORKER_RUNTIME=$(node -p 'const runtime=require(process.argv[1]);
      runtime.executionMode ?? (runtime.minimaxOnly === true ? "minimax" : "codex")' "$previous_runtime")
    export STEER_WORKER_RUNTIME
  fi
  case "${STEER_WORKER_RUNTIME:-codex}" in
    minimax) ;;
    glm) ;;
    codex) ensure_codex ;;
    *) die 'Worker 执行环境应为 codex、minimax 或 glm。' ;;
  esac
  if ! bash "$base/steer.sh" minimax install; then
    if [[ "${STEER_WORKER_RUNTIME:-codex}" == minimax && ! -x "$active/steer-tools/minimax/current/bin/mcode" ]]; then
      die 'MiniMax Code 尚未安装成功，请检查 npm 网络后重新运行安装脚本。'
    fi
    printf '%s\n' 'MiniMax Code 暂未更新，Worker 启动后会自动重试。' >&2
  fi
fi
node "$base/scripts/init-autoloop.mjs" "$role"

plugin="$active/plugins/steer-engine-management"
configured="$active/steer-node/setup-role"
unchanged=false
if [[ -d "$plugin/node_modules" && -f "$configured" && "$(cat "$configured")" == "$role" ]] &&
   diff -qr -x node_modules "$base/steer-engine-management" "$plugin" >/dev/null; then
  unchanged=true
fi
bash "$base/steer.sh" install
runtime_matches=true
if [[ "$role" != engine ]]; then
  runtime_matches=false
  if [[ -f "$previous_runtime" ]] && node -e '
    const runtime=require(process.argv[1]);
    const installed=runtime.executionMode ?? (runtime.minimaxOnly === true ? "minimax" : "codex");
    const access=process.env.STEER_FORMAL_LEAD_ACCESS;
    const sameAccess=installed !== "codex" || access === undefined || access === (runtime.formalLeadAccess === true ? "1" : "0");
    process.exit(installed === process.argv[2] && sameAccess ? 0 : 1)' "$previous_runtime" "${STEER_WORKER_RUNTIME:-codex}"; then
    runtime_matches=true
  fi
fi
if [[ "$role" == worker ]]; then
  [[ -f "$plugin/worker-enroll.mjs" ]] || die '当前安装包没有 Worker MQTT 接入入口。'
  enrolled=false
  rejoin=false
  if [[ -f "$active/config.json" ]] && node -e 'process.exit(require(process.argv[1]).steerMqtt ? 0 : 1)' "$active/config.json"; then
    enrolled=true
    if [[ -t 0 ]]; then
      node "$plugin/worker-enroll.mjs" --status
      printf '%s\n' '1 保留当前 Worker 登记' '2 用新 Worker 接入码切换引擎' '0 取消'
      printf '请选择 [0-2]: '
      read -r worker_choice || exit 1
      case "$worker_choice" in
        1) ;;
        2) rejoin=true ;;
        0) exit 0 ;;
        *) die '请选择 0、1 或 2。' ;;
      esac
    fi
  else
    node "$plugin/worker-enroll.mjs"
    [[ -f "$active/config.json" ]] &&
      node -e 'process.exit(require(process.argv[1]).steerMqtt ? 0 : 1)' "$active/config.json" ||
      die 'Worker MQTT 接入未保存正式配置，Autoloop 服务尚未启动。'
  fi
  if [[ "$rejoin" == true ]]; then
    bash "$base/steer.sh" runtime
    node "$plugin/worker-enroll.mjs" --replace
  elif [[ "$unchanged" != true || "$enrolled" != true || "$runtime_matches" != true ]] || ! native_running; then
    bash "$base/steer.sh" runtime
    node "$plugin/start-service.mjs"
  fi
  echo '正在等待引擎确认 Worker 在线（最多 75 秒）…'
  node "$plugin/worker-enroll.mjs" --wait 75
else
  # 已登记的交互安装须明确选择。切换通过同一实例的事务入口保留失败回退能力。
  switch_engine=false
  if [[ -f "$active/steer-node/identity.json" && -t 0 ]]; then
    printf '%s\n' '本机已接入引擎。请选择如何继续。' '1 保留当前引擎' '2 使用新接入码切换到另一引擎' '0 取消'
    printf '请选择 [0-2]: '
    read -r engine_choice || exit 1
    case "$engine_choice" in
      1) ;;
      2) switch_engine=true ;;
      0) exit 0 ;;
      *) die '请选择 0、1 或 2。' ;;
    esac
  fi
  mail_ready=false
  if [[ -f "$active/steer-mail-credentials.json" && -f "$active/steer-node/activation.json" ]] && node -e '
    const config=require(process.argv[1]), receipt=require(process.argv[2]);
    const channel=Object.entries(config.channels ?? {}).find(([id,c]) => (c.use ?? id) === "steer-engine-management")?.[1];
    process.exit(channel?.mailEnabled === true && channel.activationId === receipt.activationId && receipt.mailReady === true ? 0 : 1)' \
    "$active/config.json" "$active/steer-node/activation.json"; then
    mail_ready=true
  fi
  # 保留当前引擎时补齐运行能力。切换命令负责停止原服务、接入、确认和失败恢复。
  if [[ "$switch_engine" == true ]]; then
    bash "$base/steer.sh" runtime
    bash "$base/steer.sh" switch
  elif [[ "$unchanged" != true || "$mail_ready" != true || "$runtime_matches" != true || ! -f "$active/steer-node/identity.json" ]] || ! native_running; then
    bash "$base/steer.sh" runtime
    bash "$base/steer.sh" register
  fi
  bash "$base/steer.sh" status
fi
mkdir -p "$active/steer-node"
printf '%s\n' "$role" > "$configured"
