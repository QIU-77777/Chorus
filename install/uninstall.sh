#!/bin/sh
# CHORUS 卸载脚本（macOS）。
#
#   sh uninstall.sh [--keep-data | --remove-data] [--yes] [--dry-run]
#
# 做的事：停止守护进程 → 移除开机自启 → npm 卸载本包 → 清理安装脚本写入的 PATH 配置与内置 Node →
# 询问是否保留数据目录（成员配置、会话记录；成员的密钥保存在系统钥匙串）。
# 不停止、不修改任何其他软件，不需要管理员权限。

set -eu

# ---- 常量。更名品牌时与 src/brand.js 一起修改（test/product/install-scripts.test.mjs 会校验）
CHORUS_COMMAND="chorus"
CHORUS_DISPLAY_NAME="Chorus"
CHORUS_NPM_NAME="@qiu77777/chorus"
CHORUS_HOME_DIR_NAME=".chorus"
CHORUS_LAUNCHD_LABEL="ai.qiguang.chorus"
CHORUS_KEYCHAIN_SERVICE="chorus"
CHORUS_LEGACY_KEYCHAIN_SERVICE="ocb"
PROFILE_BEGIN="# >>> chorus >>>"
PROFILE_END="# <<< chorus <<<"

DRY_RUN="${CHORUS_INSTALL_DRY_RUN:-${OCB_INSTALL_DRY_RUN:-0}}"
DATA_CHOICE=""   # keep | remove | 空（询问）
ASSUME_YES=0
if [ -n "${CHORUS_HOME:-}" ]; then
  HOME_DIR="$CHORUS_HOME"
elif [ -n "${OCB_HOME:-}" ]; then
  HOME_DIR="$OCB_HOME"
elif [ ! -d "$HOME/$CHORUS_HOME_DIR_NAME" ] && [ -d "$HOME/.ocb" ]; then
  HOME_DIR="$HOME/.ocb"
else
  HOME_DIR="$HOME/$CHORUS_HOME_DIR_NAME"
fi
CHORUS_BIN=""

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
warn() { printf '提示：%s\n' "$*" >&2; }
die() {
  printf '\n卸载失败：%s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<EOF
用法：sh uninstall.sh [选项]

  --keep-data     保留数据目录（${HOME_DIR}）
  --remove-data   删除数据目录，并清除钥匙串里的成员密钥
  -y, --yes       不询问；没有指定数据选项时保留数据
  --dry-run       只显示将要执行的步骤
  -h, --help      显示本说明
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --keep-data) DATA_CHOICE=keep ;;
    --remove-data) DATA_CHOICE=remove ;;
    -y | --yes) ASSUME_YES=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h | --help)
      usage
      exit 0
      ;;
    *) die "不认识的选项：$1（用 --help 查看用法）" ;;
  esac
  shift
done

run() {
  if [ "$DRY_RUN" = 1 ]; then
    say "  [dry-run] $*"
    return 0
  fi
  "$@"
}

# 找到 chorus 命令：PATH、npm 全局目录、安装脚本使用的 ~/.local/bin
find_chorus() {
  c="$(command -v "$CHORUS_COMMAND" 2>/dev/null || true)"
  if [ -n "$c" ]; then
    echo "$c"
    return 0
  fi
  npm_bin=""
  if command -v npm >/dev/null 2>&1; then npm_bin="$(npm config get prefix 2>/dev/null || true)/bin"; fi
  for d in "$npm_bin" "$HOME/.local/bin" "$HOME_DIR/runtime/node/bin" /opt/homebrew/bin /usr/local/bin; do
    [ -n "$d" ] || continue
    if [ -x "$d/$CHORUS_COMMAND" ]; then
      echo "$d/$CHORUS_COMMAND"
      return 0
    fi
  done
  return 1
}

stop_daemon() {
  step "停止守护进程"
  if [ -n "$CHORUS_BIN" ]; then
    if [ "$DRY_RUN" = 1 ]; then
      say "  [dry-run] $CHORUS_COMMAND stop"
    else
      "$CHORUS_BIN" stop || warn "没能正常停止守护进程。可以执行 $CHORUS_COMMAND stop --force 后重新运行本脚本。"
    fi
  else
    say "没有找到 $CHORUS_COMMAND 命令，跳过"
  fi
}

remove_autostart() {
  step "移除开机自启"
  if [ -n "$CHORUS_BIN" ]; then
    if [ "$DRY_RUN" = 1 ]; then
      say "  [dry-run] $CHORUS_COMMAND autostart disable"
    else
      "$CHORUS_BIN" autostart disable || warn "通过命令移除自启失败，改为直接清理登记。"
    fi
  fi
  # 命令不可用（已被卸载过一次）时直接清理 LaunchAgent，保证脚本可以重复执行
  plist="$HOME/Library/LaunchAgents/$CHORUS_LAUNCHD_LABEL.plist"
  if [ -e "$plist" ]; then
    run launchctl bootout "gui/$(id -u)/$CHORUS_LAUNCHD_LABEL" 2>/dev/null || true
    run rm -f "$plist"
  fi
}

remove_package() {
  step "卸载 npm 包"
  if [ -z "$CHORUS_BIN" ]; then
    say "没有找到已安装的 ${CHORUS_COMMAND}，跳过"
    return 0
  fi
  node_dir="$(dirname "$CHORUS_BIN")"
  # chorus 与 npm 同在一个全局目录：用同目录的 npm 卸载，避免误用别的 Node 的全局目录
  if [ -x "$node_dir/npm" ]; then
    run "$node_dir/npm" uninstall -g "$CHORUS_NPM_NAME" || warn "npm 卸载失败，请手动执行 npm uninstall -g $CHORUS_NPM_NAME"
  elif command -v npm >/dev/null 2>&1; then
    # 安装脚本在 npm 全局目录不可写时使用 ~/.local
    if [ "$node_dir" = "$HOME/.local/bin" ]; then
      run npm uninstall -g --prefix "$HOME/.local" "$CHORUS_NPM_NAME" || warn "npm 卸载失败"
    else
      run npm uninstall -g "$CHORUS_NPM_NAME" || warn "npm 卸载失败"
    fi
  else
    say "没有找到 npm，跳过"
  fi
}

remove_path_block() {
  for pf in "$HOME/.zprofile" "$HOME/.bash_profile" "$HOME/.profile"; do
    [ -f "$pf" ] || continue
    grep -q "$PROFILE_BEGIN" "$pf" 2>/dev/null || continue
    step "清理 $pf 里的 PATH 配置"
    if [ "$DRY_RUN" = 1 ]; then
      say "  [dry-run] 删除 $PROFILE_BEGIN … $PROFILE_END"
    else
      sed "/$PROFILE_BEGIN/,/$PROFILE_END/d" "$pf" >"$pf.chorus-tmp" && cat "$pf.chorus-tmp" >"$pf" && rm -f "$pf.chorus-tmp"
    fi
  done
}

choose_data() {
  [ -d "$HOME_DIR" ] || {
    DATA_CHOICE=none
    return 0
  }
  [ -n "$DATA_CHOICE" ] && return 0
  if [ "$ASSUME_YES" = 1 ] || [ ! -r /dev/tty ]; then
    DATA_CHOICE=keep
    return 0
  fi
  printf '\n是否保留数据目录 %s（成员配置与会话记录）？[Y/n] ' "$HOME_DIR" >/dev/tty
  read -r answer </dev/tty || answer=""
  case "$answer" in
    n | N | no | NO) DATA_CHOICE=remove ;;
    *) DATA_CHOICE=keep ;;
  esac
}

remove_keychain_items() {
  # 成员密钥以固定 service 名存放在钥匙串。逐条删除直到没有匹配项（上限防止死循环）
  total=0
  for service in "$CHORUS_KEYCHAIN_SERVICE" "$CHORUS_LEGACY_KEYCHAIN_SERVICE"; do
    i=0
    while [ "$i" -lt 500 ] && security delete-generic-password -s "$service" >/dev/null 2>&1; do
      i=$((i + 1))
    done
    total=$((total + i))
  done
  say "已清除钥匙串里的 $total 条成员密钥"
}

handle_data() {
  step "数据目录"
  case "$DATA_CHOICE" in
    none) say "数据目录 $HOME_DIR 不存在，无需处理" ;;
    keep)
      # 内置 Node 只服务于本产品，可以删除；其余数据保留
      if [ -d "$HOME_DIR/runtime" ]; then run rm -rf "$HOME_DIR/runtime"; fi
      say "已保留数据目录 ${HOME_DIR}（重新安装后成员配置仍然可用）"
      ;;
    remove)
      if [ "$DRY_RUN" = 1 ]; then
        say "  [dry-run] 清除钥匙串里 service=$CHORUS_KEYCHAIN_SERVICE 与 service=$CHORUS_LEGACY_KEYCHAIN_SERVICE 的条目"
        say "  [dry-run] rm -rf $HOME_DIR"
      else
        remove_keychain_items
        rm -rf "$HOME_DIR"
        say "已删除数据目录 $HOME_DIR"
      fi
      ;;
  esac
}

main() {
  [ "$(uname -s)" = Darwin ] || die "这个脚本只支持 macOS。Windows 请使用 uninstall.ps1。"
  CHORUS_BIN="$(find_chorus || true)"
  [ "$DRY_RUN" = 1 ] && say "dry-run 模式：只显示步骤，不修改系统"
  choose_data
  stop_daemon
  remove_autostart
  remove_package
  remove_path_block
  handle_data
  printf '\n%s 已卸载。\n' "$CHORUS_DISPLAY_NAME"
}

main
