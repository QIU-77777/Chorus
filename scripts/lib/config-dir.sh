#!/bin/bash
# 配置目录解析。规则必须和 src/config.js 的 resolveConfigDir() 保持一致：
#   1. $CHORUS_CONFIG_DIR，并回退读取旧 $OCB_CONFIG_DIR
#   2. ~/.config/chorus；新目录不存在且旧目录存在时继续使用旧目录
#
# 用法：
#   . "$ROOT/scripts/lib/config-dir.sh"
#   CONFIG="$(chorus_config_dir "$ROOT")/config.json"

chorus_config_dir() {
  if [ -n "${CHORUS_CONFIG_DIR:-}" ]; then
    printf '%s\n' "$CHORUS_CONFIG_DIR"
    return 0
  fi
  if [ -n "${OCB_CONFIG_DIR:-}" ]; then
    printf '%s\n' "$OCB_CONFIG_DIR"
    return 0
  fi
  if [ ! -d "$HOME/.config/chorus" ] && [ -d "$HOME/.config/opencode-feishu-bridge" ]; then
    printf '%s\n' "$HOME/.config/opencode-feishu-bridge"
    return 0
  fi
  printf '%s\n' "$HOME/.config/chorus"
}

# launchd 服务名。多个机器人同机部署时，第二个实例如果不换 label，
# install-agent.sh 的 bootout 会把第一个实例一起停掉。
# 用法: chorus_label serve   →  ai.qiguang.chorus[.<实例>].serve
chorus_label() {
  local part="$1"
  local instance="${CHORUS_INSTANCE:-${OCB_INSTANCE:-}}"
  if [ -n "$instance" ]; then
    printf 'ai.qiguang.chorus.%s.%s' "$instance" "$part"
  else
    printf 'ai.qiguang.chorus.%s' "$part"
  fi
}
