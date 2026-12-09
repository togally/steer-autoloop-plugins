#!/usr/bin/env bash
# 从公共仓库下载已验证的工具包，再把输入交还给用户的终端。
set -euo pipefail
umask 077
if ! ( : </dev/tty ) 2>/dev/null; then
  echo '请在目标机器的交互终端运行安装命令。' >&2
  exit 1
fi
revision=08e0e75fd9142cb2594851e6b758a01aa9e2fbac
stage=$(mktemp -d "${TMPDIR:-/tmp}/steer-tools.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
curl -fsSL --retry 2 "https://codeload.github.com/togally/steer-autoloop-plugins/tar.gz/$revision" -o "$stage/tools.tar.gz"
tar -xzf "$stage/tools.tar.gz" -C "$stage"
bash "$stage/steer-autoloop-plugins-$revision/steer.sh" "$@" </dev/tty
