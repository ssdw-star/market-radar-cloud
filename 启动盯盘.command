#!/bin/zsh
set -eu
RADAR_LAUNCHER_DIR=${0:A:h}
RADAR_NODE=${commands[node]:-}
if [[ -z "$RADAR_NODE" ]]; then
  for RADAR_CANDIDATE in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [[ -x "$RADAR_CANDIDATE" ]]; then
      RADAR_NODE=$RADAR_CANDIDATE
      break
    fi
  done
fi
if [[ -z "$RADAR_NODE" ]]; then
  print -u2 '未找到 Node.js。请安装 Node.js 22 或更新版本后再次双击此文件。'
  exit 1
fi
exec "$RADAR_NODE" "$RADAR_LAUNCHER_DIR/run.mjs" "$@"
