#!/bin/sh
# NodePulse Agent 一键安装脚本
#
# 用法（面板「添加服务器」会生成带参数的完整命令）：
#   curl -fsSL https://<你的面板域名>/install.sh | \
#     NODEPULSE_SERVER=wss://<你的面板域名> \
#     NODEPULSE_ID=<server_id> \
#     NODEPULSE_TOKEN=<token> sh
#
# 可选环境变量：
#   NODEPULSE_DOWNLOAD_URL  Agent 二进制下载地址（默认从面板同源
#                           <面板>/agent/nodepulse-agent-<arch> 下载，
#                           arch 为 x86_64 或 aarch64，均为静态 musl
#                           二进制，不依赖系统 glibc 版本，老系统可跑；
#                           覆盖时须在同地址旁提供 <地址>.sha256 校验文件，
#                           或用 NODEPULSE_SHA256 直接给出期望哈希）
#   NODEPULSE_SHA256        期望的二进制 SHA-256（设置后优先于 .sha256 文件）
#   NODEPULSE_BINARY        本地已有的 Agent 二进制路径（跳过下载，离线安装用）
#   NODEPULSE_INTERVAL      上报间隔秒数，默认 5
#   NODEPULSE_USER          运行 Agent 的系统用户，默认 root
#                           （终端模式需要以该用户身份开 shell，请谨慎选择）
#
# 安全说明：Agent 支持服务端下发的命令终端，等于给面板管理员远程执行权限。
# 终端在面板里默认关闭、逐台开启；token 请勿泄露，泄露后在面板删除该服务器重建。
set -eu

SERVER="${NODEPULSE_SERVER:-}"
SERVER_ID="${NODEPULSE_ID:-${NODEPULSE_SERVER_ID:-}}"
TOKEN="${NODEPULSE_TOKEN:-}"
# 也支持参数形式: sh install.sh --server wss://... --id <id> --token <token>
while [ $# -gt 0 ]; do
  case "$1" in
    --server) SERVER="$2"; shift 2 ;;
    --id) SERVER_ID="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --interval) NODEPULSE_INTERVAL="$2"; shift 2 ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
done
INTERVAL="${NODEPULSE_INTERVAL:-5}"
RUN_USER="${NODEPULSE_USER:-root}"
BIN_PATH="/usr/local/bin/nodepulse-agent"
CONF_DIR="/etc/nodepulse"
CONF_FILE="$CONF_DIR/agent.env"
SERVICE_FILE="/etc/systemd/system/nodepulse-agent.service"

die() { echo "错误: $*" >&2; exit 1; }
info() { echo "==> $*"; }

[ -n "$SERVER" ] || die "缺少 NODEPULSE_SERVER（形如 wss://panel.example.com）"
[ -n "$SERVER_ID" ] || die "缺少 NODEPULSE_ID"
[ -n "$TOKEN" ] || die "缺少 NODEPULSE_TOKEN"
[ "$(id -u)" = "0" ] || die "请用 root 运行（sudo sh）"
command -v systemctl >/dev/null 2>&1 || die "未找到 systemctl，本脚本需要 systemd"

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) ASSET_ARCH="x86_64" ;;
  aarch64|arm64) ASSET_ARCH="aarch64" ;;
  *) die "不支持的架构: $ARCH（面板同源提供 x86_64 / aarch64 静态 musl 二进制）" ;;
esac

# 面板同源 HTTP(S) 基地址：wss://→https://，ws://→http://，去掉尾部斜杠
case "$SERVER" in
  wss://*) HTTP_BASE="https://${SERVER#wss://}" ;;
  ws://*)  HTTP_BASE="http://${SERVER#ws://}" ;;
  *)       HTTP_BASE="$SERVER" ;;
esac
HTTP_BASE="${HTTP_BASE%/}"

download() { # $1=URL $2=输出文件
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$2" "$1"
  else
    die "需要 curl 或 wget"
  fi
}

sha256_of() { # $1=文件，输出小写十六进制哈希
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{print $NF}'
  else
    die "需要 sha256sum / shasum / openssl 之一来校验下载文件"
  fi
}

verify_sha256() { # $1=文件 $2=期望哈希
  EXPECTED="$(printf %s "$2" | tr 'A-F' 'a-f')"
  ACTUAL="$(sha256_of "$1")"
  [ "$ACTUAL" = "$EXPECTED" ] || die "SHA-256 校验失败（期望 $EXPECTED，实际 $ACTUAL），已中止安装"
  info "SHA-256 校验通过"
}

# 1. 获取二进制
TMP_BIN="$(mktemp)"
trap 'rm -f "$TMP_BIN"' EXIT
if [ -n "${NODEPULSE_BINARY:-}" ]; then
  info "使用本地二进制: $NODEPULSE_BINARY"
  cp "$NODEPULSE_BINARY" "$TMP_BIN"
  [ -z "${NODEPULSE_SHA256:-}" ] || verify_sha256 "$TMP_BIN" "$NODEPULSE_SHA256"
else
  URL="${NODEPULSE_DOWNLOAD_URL:-$HTTP_BASE/agent/nodepulse-agent-$ASSET_ARCH}"
  info "下载 Agent: $URL"
  download "$URL" "$TMP_BIN" || die "下载失败: $URL"
  if [ -n "${NODEPULSE_SHA256:-}" ]; then
    verify_sha256 "$TMP_BIN" "$NODEPULSE_SHA256"
  else
    TMP_SUM="$(mktemp)"
    trap 'rm -f "$TMP_BIN" "$TMP_SUM"' EXIT
    download "$URL.sha256" "$TMP_SUM" || die "下载校验文件失败: $URL.sha256（或设置 NODEPULSE_SHA256）"
    verify_sha256 "$TMP_BIN" "$(awk '{print $1}' "$TMP_SUM")"
  fi
fi
chmod +x "$TMP_BIN"
"$TMP_BIN" --help >/dev/null 2>&1 || die "二进制无法运行（架构不匹配或文件损坏）"
install -m 0755 "$TMP_BIN" "$BIN_PATH"
info "已安装 $BIN_PATH"

# 2. 写配置（token 只进这个文件，权限 600）
mkdir -p "$CONF_DIR"
umask 077
cat > "$CONF_FILE" <<EOF
NODEPULSE_SERVER=$SERVER
NODEPULSE_ID=$SERVER_ID
NODEPULSE_TOKEN=$TOKEN
NODEPULSE_INTERVAL=$INTERVAL
EOF
chmod 600 "$CONF_FILE"
info "已写配置 $CONF_FILE（600）"

# 3. systemd 服务
cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=NodePulse Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
EnvironmentFile=$CONF_FILE
ExecStart=$BIN_PATH
Restart=always
RestartSec=3
# 资源上限兜底：正常占用远低于此
MemoryMax=64M
CPUQuota=20%

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now nodepulse-agent
sleep 2
if systemctl is-active --quiet nodepulse-agent; then
  info "NodePulse Agent 已启动，回到面板查看该服务器是否在线。"
  echo "    查看日志: journalctl -u nodepulse-agent -f"
else
  echo "服务启动失败，最近日志：" >&2
  journalctl -u nodepulse-agent -n 30 --no-pager >&2 || true
  exit 1
fi
