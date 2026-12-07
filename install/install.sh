#!/bin/sh
# CHORUS 安装脚本（macOS）。
#
#   curl -fsSL https://raw.githubusercontent.com/QIU-77777/Chorus/main/install/install.sh | sh
#   sh install.sh [--dry-run] [--no-open] [--no-autostart] [--package <npm 安装来源>]
#
# 做的事：确认 Node >= 20（没有就在用户目录安装，不用 sudo）→ npm 全局安装本包 →
# 启动守护进程 → 注册开机自启 → 打开管理页面。可以重复执行：重复执行等于升级并重启。
# 不需要管理员权限，不读取也不写入任何密钥。
#
# 环境变量：
#   CHORUS_PACKAGE        安装来源（npm 包名、版本号、tgz 路径或 URL）。默认取 GitHub 最新 release。
#   CHORUS_HOME           数据目录，默认 ~/.chorus
#   CHORUS_NODE_MIRROR    Node 下载镜像，默认 https://nodejs.org/dist
#   CHORUS_NO_MODIFY_PATH 设为 1 时不修改 shell 配置文件
#   CHORUS_INSTALL_DRY_RUN 设为 1 等同 --dry-run

set -eu

# ---- 常量。更名品牌时与 src/brand.js 一起修改（test/product/install-scripts.test.mjs 会校验）
CHORUS_COMMAND="chorus"
CHORUS_DISPLAY_NAME="Chorus"
CHORUS_RELEASE_URL="https://github.com/QIU-77777/Chorus/releases/latest/download/chorus.tgz"
CHORUS_HOME_DIR_NAME=".chorus"
NODE_MIN_MAJOR=20
NODE_LTS_LINE="v22.x"
PROFILE_BEGIN="# >>> chorus >>>"
PROFILE_END="# <<< chorus <<<"

DRY_RUN="${CHORUS_INSTALL_DRY_RUN:-0}"
OPEN_BROWSER=1
AUTOSTART=1
PACKAGE="${CHORUS_PACKAGE:-$CHORUS_RELEASE_URL}"
NODE_MIRROR="${CHORUS_NODE_MIRROR:-https://nodejs.org/dist}"
UNAME="${CHORUS_INSTALL_UNAME:-$(uname -s)}"
HOME_DIR="${CHORUS_HOME:-$HOME/$CHORUS_HOME_DIR_NAME}"
RUNTIME_DIR="$HOME_DIR/runtime"
ORIGINAL_PATH="$PATH"
TMP_DIR=""

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
warn() { printf '提示：%s\n' "$*" >&2; }
die() {
  printf '\n安装失败：%s\n' "$*" >&2
  exit 1
}

cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then rm -rf "$TMP_DIR"; fi
}
# EXIT 陷阱要显式沿用原退出码，否则部分 sh 会把退出码变成 cleanup 的返回值
trap 'rc=$?; cleanup; exit $rc' EXIT
trap 'exit 130' INT TERM

usage() {
  cat <<EOF
用法：sh install.sh [选项]

  --dry-run         只显示将要执行的步骤，不修改系统
  --no-open         安装完成后不打开浏览器
  --no-autostart    不注册开机自启
  --package <来源>  安装来源（npm 包名、tgz 路径或 URL），默认取 GitHub 最新 release
  -h, --help        显示本说明
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --no-open) OPEN_BROWSER=0 ;;
    --no-autostart) AUTOSTART=0 ;;
    --package)
      [ $# -ge 2 ] || die "--package 需要一个参数"
      PACKAGE="$2"
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *) die "不认识的选项：$1（用 --help 查看用法）" ;;
  esac
  shift
done

# run：dry-run 时只打印命令
run() {
  if [ "$DRY_RUN" = 1 ]; then
    say "  [dry-run] $*"
    return 0
  fi
  "$@"
}

# ---- 环境检查 ----
check_system() {
  case "$UNAME" in
    Darwin) ;;
    *) die "这个脚本只支持 macOS（当前系统：${UNAME}）。Windows 请使用 install.ps1。" ;;
  esac
  command -v curl >/dev/null 2>&1 || die "找不到 curl。macOS 自带 curl，请检查 PATH 设置。"
  [ -n "${HOME:-}" ] || die "环境变量 HOME 为空，无法确定安装位置。"
}

# 返回 0：$1 指向的 node 版本 >= NODE_MIN_MAJOR
node_ok() {
  [ -x "$1" ] || return 1
  major="$("$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null)" || return 1
  case "$major" in
    '' | *[!0-9]*) return 1 ;;
  esac
  [ "$major" -ge "$NODE_MIN_MAJOR" ]
}

# 目录存在且当前用户可写，或者不存在但其父目录可写
dir_writable() {
  d="$1"
  while [ ! -e "$d" ] && [ "$d" != "/" ]; do d="$(dirname "$d")"; done
  [ -w "$d" ]
}

# ---- Node ----
NODE_BIN_DIR=""
NODE_FROM_RUNTIME=0

find_existing_node() {
  n="$(command -v node 2>/dev/null || true)"
  if [ -n "$n" ] && node_ok "$n"; then
    NODE_BIN_DIR="$(dirname "$n")"
    say "已找到 Node $("$n" -v)（${n}）"
    return 0
  fi
  if node_ok "$RUNTIME_DIR/node/bin/node"; then
    NODE_BIN_DIR="$RUNTIME_DIR/node/bin"
    NODE_FROM_RUNTIME=1
    say "使用已安装的 Node $("$NODE_BIN_DIR/node" -v)（${NODE_BIN_DIR}）"
    return 0
  fi
  return 1
}

install_node_with_nvm() {
  nvm_dir="${NVM_DIR:-$HOME/.nvm}"
  [ -s "$nvm_dir/nvm.sh" ] || return 1
  say "检测到 nvm，使用 nvm 安装 Node 22"
  [ "$DRY_RUN" = 1 ] && {
    say "  [dry-run] nvm install 22"
    NODE_BIN_DIR="$nvm_dir/versions/node/（nvm 安装的 v22）/bin"
    return 0
  }
  # nvm.sh 不兼容 set -e / set -u，放进子 shell 里执行
  path="$(
    set +eu
    NVM_DIR="$nvm_dir"
    . "$nvm_dir/nvm.sh" >/dev/null 2>&1
    nvm install 22 >&2 || exit 1
    nvm which 22
  )" || return 1
  node_ok "$path" || return 1
  NODE_BIN_DIR="$(dirname "$path")"
}

install_node_with_brew() {
  command -v brew >/dev/null 2>&1 || return 1
  say "检测到 Homebrew，使用 brew 安装 node@22"
  [ "$DRY_RUN" = 1 ] && {
    say "  [dry-run] brew install node@22"
    NODE_BIN_DIR="（brew 安装的 node@22）/bin"
    return 0
  }
  brew install node@22 >&2 || return 1
  prefix="$(brew --prefix node@22 2>/dev/null)" || return 1
  node_ok "$prefix/bin/node" || return 1
  NODE_BIN_DIR="$prefix/bin"
}

install_node_download() {
  case "$(uname -m)" in
    arm64 | aarch64) narch="arm64" ;;
    x86_64) narch="x64" ;;
    *) die "不支持的处理器架构：$(uname -m)" ;;
  esac
  base="$NODE_MIRROR/latest-$NODE_LTS_LINE"
  say "从 $NODE_MIRROR 下载官方 Node 二进制到 ${RUNTIME_DIR}（不需要管理员权限）"
  if [ "$DRY_RUN" = 1 ]; then
    say "  [dry-run] 下载 $base/node-v22.*-darwin-$narch.tar.gz，校验 SHA256 后解压"
    NODE_BIN_DIR="$RUNTIME_DIR/node/bin"
    NODE_FROM_RUNTIME=1
    return 0
  fi
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/chorus-install.XXXXXX")"
  curl -fsSL "$base/SHASUMS256.txt" -o "$TMP_DIR/SHASUMS256.txt" ||
    die "无法下载 Node 校验文件（$base/SHASUMS256.txt）。请检查网络，或设置 CHORUS_NODE_MIRROR 使用镜像，也可以先自行安装 Node $NODE_MIN_MAJOR 或更新版本后重新运行。"
  entry="$(grep " node-v[0-9.]*-darwin-$narch.tar.gz\$" "$TMP_DIR/SHASUMS256.txt" | head -n 1)"
  [ -n "$entry" ] || die "校验文件里没有 darwin-$narch 的 Node 安装包。"
  want="${entry%% *}"
  file="${entry##* }"
  dir="${file%.tar.gz}"
  curl -fSL --progress-bar "$base/$file" -o "$TMP_DIR/$file" || die "下载 Node 失败（$base/${file}）。请检查网络后重试。"
  got="$(shasum -a 256 "$TMP_DIR/$file" | cut -d ' ' -f 1)"
  [ "$got" = "$want" ] || die "Node 安装包校验失败（期望 ${want}，实际 ${got}）。已放弃安装，请重试。"
  mkdir -p "$RUNTIME_DIR"
  rm -rf "${RUNTIME_DIR:?}/$dir"
  tar -xzf "$TMP_DIR/$file" -C "$RUNTIME_DIR" || die "解压 Node 安装包失败。"
  ln -sfn "$RUNTIME_DIR/$dir" "$RUNTIME_DIR/node"
  node_ok "$RUNTIME_DIR/node/bin/node" || die "解压后的 Node 无法运行。"
  NODE_BIN_DIR="$RUNTIME_DIR/node/bin"
  NODE_FROM_RUNTIME=1
  say "已安装 Node $("$NODE_BIN_DIR/node" -v)"
}

ensure_node() {
  step "检查 Node（需要 $NODE_MIN_MAJOR 或更新版本）"
  find_existing_node && return 0
  say "没有找到可用的 Node，开始安装"
  install_node_with_nvm && return 0
  install_node_with_brew && return 0
  install_node_download
}

# ---- 安装本包 ----
CHORUS_BIN=""
CHORUS_BIN_DIR=""

install_package() {
  step "安装 ${CHORUS_DISPLAY_NAME}（来源：${PACKAGE}）"
  PATH="$NODE_BIN_DIR:$PATH"
  export PATH
  if [ "$DRY_RUN" = 1 ]; then
    say "  [dry-run] npm install -g $PACKAGE"
    CHORUS_BIN_DIR="$NODE_BIN_DIR"
    CHORUS_BIN="$CHORUS_BIN_DIR/$CHORUS_COMMAND"
    return 0
  fi
  command -v npm >/dev/null 2>&1 || die "Node 自带的 npm 不可用，请重新安装 Node。"
  npm_prefix="$(npm config get prefix 2>/dev/null || true)"
  prefix_args=""
  CHORUS_BIN_DIR="$npm_prefix/bin"
  if [ -z "$npm_prefix" ] || ! dir_writable "$npm_prefix"; then
    # 系统目录（如 /usr/local）需要 sudo。装到用户目录，避免要求管理员权限
    prefix_args="--prefix $HOME/.local"
    CHORUS_BIN_DIR="$HOME/.local/bin"
    say "npm 全局目录 ${npm_prefix:-（未知）} 当前用户不可写，改为安装到 $HOME/.local"
  fi
  TMP_DIR="${TMP_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/chorus-install.XXXXXX")}"
  log="$TMP_DIR/npm-install.log"
  # shellcheck disable=SC2086  # prefix_args 是有意拆分的两个词
  if ! npm install -g $prefix_args --no-fund --no-audit "$PACKAGE" >"$log" 2>&1; then
    tail -n 20 "$log" >&2
    die "npm 安装失败（上面是日志末尾）。请检查网络和安装来源：$PACKAGE"
  fi
  CHORUS_BIN="$CHORUS_BIN_DIR/$CHORUS_COMMAND"
  [ -x "$CHORUS_BIN" ] || die "安装完成但找不到命令 ${CHORUS_BIN}。"
  say "已安装 $CHORUS_DISPLAY_NAME $("$CHORUS_BIN" --version)"
}

# ---- 稳定的用户级命令入口 ----
CHORUS_SHIM_DIR="$HOME_DIR/bin"
CHORUS_SHIM="$CHORUS_SHIM_DIR/$CHORUS_COMMAND"

shell_quote() {
  printf "%s" "$1" | sed "s/'/'\\\\''/g"
}

ensure_cli_shim() {
  step "创建稳定的 $CHORUS_COMMAND 命令入口（${CHORUS_SHIM}）"
  if [ "$DRY_RUN" = 1 ]; then
    say "  [dry-run] 写入 ${CHORUS_SHIM}，指向 $CHORUS_BIN"
    return 0
  fi
  mkdir -p "$CHORUS_SHIM_DIR"
  tmp="$CHORUS_SHIM.chorus-tmp.$$"
  {
    echo '#!/bin/sh'
    echo "exec $(shell_quote "$NODE_BIN_DIR/node") $(shell_quote "$CHORUS_BIN") \"\$@\""
  } >"$tmp"
  chmod 755 "$tmp"
  mv -f "$tmp" "$CHORUS_SHIM"
  "$CHORUS_SHIM" --version >/dev/null || die "命令入口创建失败：$CHORUS_SHIM"
}

# ---- PATH ----
path_has() {
  case ":$ORIGINAL_PATH:" in
    *":$1:"*) return 0 ;;
  esac
  return 1
}

profile_file() {
  case "${SHELL:-}" in
    */zsh) echo "$HOME/.zprofile" ;;
    */bash) echo "$HOME/.bash_profile" ;;
    *) echo "$HOME/.profile" ;;
  esac
}

ensure_path() {
  dirs=""
  path_has "$CHORUS_SHIM_DIR" || dirs="$CHORUS_SHIM_DIR"
  [ -n "$dirs" ] || return 0
  if [ "${CHORUS_NO_MODIFY_PATH:-0}" = 1 ]; then
    warn "$CHORUS_COMMAND 所在目录不在 PATH 中。请自行把 $dirs 加入 PATH。"
    return 0
  fi
  pf="$(profile_file)"
  step "把 $dirs 加入 PATH（写入 ${pf}）"
  if [ "$DRY_RUN" = 1 ]; then
    say "  [dry-run] 在 $pf 写入 $PROFILE_BEGIN … $PROFILE_END"
    return 0
  fi
  touch "$pf"
  # 先删除旧的配置块再追加，重复执行不会累积
  sed "/$PROFILE_BEGIN/,/$PROFILE_END/d" "$pf" >"$pf.chorus-tmp" && cat "$pf.chorus-tmp" >"$pf" && rm -f "$pf.chorus-tmp"
  {
    echo "$PROFILE_BEGIN"
    echo "export PATH=\"$dirs:\$PATH\""
    echo "$PROFILE_END"
  } >>"$pf"
  say "新打开的终端里即可直接使用 $CHORUS_COMMAND 命令"
}

# ---- 启动 ----
start_daemon() {
  step "启动 $CHORUS_DISPLAY_NAME"
  if [ "$DRY_RUN" = 1 ]; then
    say "  [dry-run] $CHORUS_COMMAND stop（如果旧版本正在运行）"
    say "  [dry-run] $CHORUS_COMMAND start --no-open"
    return 0
  fi
  if "$CHORUS_BIN" status >/dev/null 2>&1; then
    say "检测到正在运行的旧版本，重启以加载新版本"
    "$CHORUS_BIN" stop || die "无法停止正在运行的守护进程。请执行 $CHORUS_COMMAND stop --force 后重新运行本脚本。"
  fi
  "$CHORUS_BIN" start --no-open >/dev/null ||
    die "守护进程没有启动成功。日志：$HOME_DIR/logs/daemon.log"
  say "守护进程已启动"
}

enable_autostart() {
  [ "$AUTOSTART" = 1 ] || return 0
  step "注册开机自启（登录后自动启动）"
  if [ "$DRY_RUN" = 1 ]; then
    say "  [dry-run] $CHORUS_COMMAND autostart enable"
    return 0
  fi
  if "$CHORUS_BIN" autostart enable; then :; else
    warn "开机自启没有注册成功，不影响使用。以后可以在管理页面「设置」里打开，或执行 $CHORUS_COMMAND autostart enable。"
  fi
}

open_page() {
  [ "$OPEN_BROWSER" = 1 ] || return 0
  step "打开管理页面"
  if [ "$DRY_RUN" = 1 ]; then
    say "  [dry-run] $CHORUS_COMMAND open"
    return 0
  fi
  "$CHORUS_BIN" open || warn "没能自动打开浏览器。执行 $CHORUS_COMMAND open --no-open 可得到页面链接。"
}

main() {
  check_system
  [ "$DRY_RUN" = 1 ] && say "dry-run 模式：只显示步骤，不修改系统"
  ensure_node
  install_package
  ensure_cli_shim
  ensure_path
  say "命令入口：$CHORUS_SHIM"
  say "如果当前终端仍找不到命令，zsh 请执行 rehash，或重新打开终端。"
  start_daemon
  enable_autostart
  open_page
  printf '\n%s 已就绪。常用命令：\n  %s open     打开管理页面\n  %s status   查看运行状态\n  %s stop     停止\n' "$CHORUS_DISPLAY_NAME" "$CHORUS_COMMAND" "$CHORUS_COMMAND" "$CHORUS_COMMAND"
}

main
