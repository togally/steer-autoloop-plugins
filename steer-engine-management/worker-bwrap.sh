#!/bin/bash
# Codex 的受限读 profile 在 Linux 使用合成根。只读封住其挂载层，
# 保留 Codex 给业务目录单独建立的可写 bind。
set -eu
real=/usr/bin/bwrap
if [[ ! -x "$real" ]]; then real=/bin/bwrap; fi
args=("$@")
for ((i=0; i<${#args[@]}; i++)); do
  if [[ "${args[i]}" == -- ]]; then
    exec "$real" "${args[@]:0:i}" --remount-ro / --remount-ro /dev "${args[@]:i}"
  fi
done
if [[ "$#" == 1 && ( "$1" == --help || "$1" == --version ) ]]; then
  exec "$real" "$@"
fi
echo '无法确认 Codex 的 Bubblewrap 挂载边界' >&2
exit 1
