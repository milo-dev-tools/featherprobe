#!/bin/sh
# FeatherProbe 羽毛探针 · 首次安装（也可用 --server、--id、--token、--interval 参数）
#   FEATHERPROBE_SERVER=wss://panel.example.com FEATHERPROBE_ID=<id> FEATHERPROBE_TOKEN=<token> sh install.sh
#   可选 FEATHERPROBE_INTERVAL（默认 5）、FEATHERPROBE_USER（默认 root）、
#   FEATHERPROBE_BINARY（首次离线安装的本地发布包）、FEATHERPROBE_SHA256（附加校验）。
#   兼容 NODEPULSE_*。保留原服务、路径和落盘配置键，便于原地升级。
# 通过 GitHub Releases 下载固定版本。在线、离线均使用本脚本内置的架构摘要。
# 升级时沿用已有系统服务和配置。
#   sh install.sh --upgrade
#   sh install.sh --upgrade --allow-plugin-install
#   sh install.sh --upgrade --disable-plugin-install
# 首次安装默认不允许面板安装插件，升级默认保留原授权。
# Agent 终端和插件均涉及节点权限，请妥善保护面板账号和令牌。
set +x
set -eu
umask 077

die() { echo "错误：$*" >&2; exit 1; }
info() { echo "==> $*"; }

# 由发布工具同步，不读取同站的可变校验文件。
AGENT_VERSION=0.11.0
SHA256_X86_64=89e761e592660acba923db529ea4b8eab77ccc342193a82137f8ab97b93ca8ba
SHA256_AARCH64=e969bfd192f75f1b908bec84d5cf3ddf3404b8e4a319e8dff4b3dbeed14dab00

BIN_DIR=/usr/local/bin
BIN_PATH="$BIN_DIR/nodepulse-agent"
CONF_DIR=/etc/nodepulse
CONF_FILE="$CONF_DIR/agent.env"
SERVICE_DIR=/etc/systemd/system
SERVICE_FILE="$SERVICE_DIR/nodepulse-agent.service"
SERVICE=nodepulse-agent
UPGRADE=0
NEW_ARGS=0
PERMISSION=
SERVER="${FEATHERPROBE_SERVER:-${NODEPULSE_SERVER:-}}"
SERVER_ID="${FEATHERPROBE_ID:-${FEATHERPROBE_SERVER_ID:-${NODEPULSE_ID:-${NODEPULSE_SERVER_ID:-}}}}"
TOKEN="${FEATHERPROBE_TOKEN:-${NODEPULSE_TOKEN:-}}"
unset FEATHERPROBE_TOKEN NODEPULSE_TOKEN
INTERVAL="${FEATHERPROBE_INTERVAL:-${NODEPULSE_INTERVAL:-5}}"
RUN_USER="${FEATHERPROBE_USER:-${NODEPULSE_USER:-root}}"
LOCAL_BINARY="${FEATHERPROBE_BINARY:-${NODEPULSE_BINARY:-}}"
EXTRA_SHA256="${FEATHERPROBE_SHA256:-${NODEPULSE_SHA256:-}}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --upgrade) UPGRADE=1 ;;
    --allow-plugin-install|--disable-plugin-install)
      [ -z "$PERMISSION" ] || die "请只指定一次插件安装权限"
      if [ "$1" = --allow-plugin-install ]; then PERMISSION=1; else PERMISSION=0; fi ;;
    --server|--id|--token|--interval)
      [ "$#" -ge 2 ] || die "缺少参数值"
      NEW_ARGS=1
      case "$1" in
        --server) SERVER="$2" ;;
        --id) SERVER_ID="$2" ;;
        --token) TOKEN="$2" ;;
        --interval) INTERVAL="$2" ;;
      esac
      shift ;;
    *) die "未知参数" ;;
  esac
  shift
done

[ "$(id -u)" = 0 ] || die "请用 root 运行（sudo sh）"
command -v systemctl >/dev/null 2>&1 || die "本脚本需要 systemd"

# 从父目录到子目录逐项检查。不跟随符号链接，不接管非 root 可写的既有路径。
trusted_path() {
  [ ! -L "$1" ] || die "拒绝符号链接 $1"
  case "$(stat -c '%u:%a' "$1")" in
    0:*[2367]?|0:*[2367]) die "目录或文件允许其他用户写入 $1" ;;
    0:*) ;;
    *) die "路径必须归 root 所有 $1" ;;
  esac
}
trusted_dir() {
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then mkdir -m 0755 "$1"; fi
  [ -d "$1" ] || die "目录不可用 $1"
  trusted_path "$1"
}
for d in /usr /usr/local "$BIN_DIR" /etc "$CONF_DIR" /etc/systemd "$SERVICE_DIR"; do
  trusted_dir "$d"
done
for f in "$BIN_PATH" "$CONF_FILE" "$SERVICE_FILE"; do
  if [ -e "$f" ] || [ -L "$f" ]; then
    [ -f "$f" ] || die "不是普通文件 $f"
    trusted_path "$f"
  elif [ "$UPGRADE" = 1 ]; then
    die "缺少 $f，请先安装 Agent"
  fi
done

# 只读原安装器写入的单行值。绝不 source 或 eval 服务的 EnvironmentFile。
read_setting() {
  awk -v key="$1" '
    $0 ~ ("^[[:space:]]*(FEATHERPROBE|NODEPULSE)_" key "[[:space:]]*=") {
      sub(/^[^=]*=[[:space:]]*/, ""); sub(/[[:space:]]+$/, "")
      if (/^".*"$/ || /^\047.*\047$/) $0=substr($0,2,length($0)-2)
      value=$0
      count++
    }
    END { if (count > 1) exit 1; if (count) print value }
  ' "$CONF_FILE"
}

[ -z "${FEATHERPROBE_DOWNLOAD_URL:-}${NODEPULSE_DOWNLOAD_URL:-}" ] || die "不支持自定义下载地址，请使用 GitHub 发布包"
if [ "$UPGRADE" = 1 ]; then
  [ "$NEW_ARGS" = 0 ] || die "升级时不能覆盖服务器、令牌或上报间隔"
  [ -z "$LOCAL_BINARY" ] || die "升级只允许通过 GitHub Releases 下载"
  SERVER="$(read_setting SERVER)" || die "原配置中的面板地址不唯一"
  ALLOW="$PERMISSION"
  if [ -z "$ALLOW" ]; then
    ALLOW="$(read_setting PLUGIN_INSTALL)" || die "原配置中的插件授权不唯一"
    ALLOW="${ALLOW:-0}"
  fi
else
  ALLOW="${PERMISSION:-0}"
  [ -n "$SERVER_ID" ] && [ -n "$TOKEN" ] || die "缺少 FEATHERPROBE_ID 或 FEATHERPROBE_TOKEN"
  case "$SERVER_ID$TOKEN$INTERVAL$RUN_USER" in *[[:cntrl:]]*) die "配置参数包含控制字符" ;; esac
  case "$INTERVAL" in ''|*[!0-9]*) die "无效的上报间隔" ;; esac
  case "$RUN_USER" in ''|*[!a-zA-Z0-9_.-]*) die "无效的服务用户" ;; esac
  if [ "$ALLOW" = 1 ]; then
    case "$RUN_USER" in root|0) ;; *) die "授权安装插件需要 root 服务用户" ;; esac
  fi
fi
case "$ALLOW" in 0|1) ;; *) die "无效的插件授权值" ;; esac

case "$SERVER" in
  wss://*|https://*) SCHEME=https ;;
  ws://*|http://*) SCHEME=http ;;
  *) die "请指定有效的面板地址" ;;
esac
HOST="${SERVER#*://}"
HOST="${HOST%/}"
case "$HOST" in *[[:cntrl:]]*) die "面板地址包含控制字符" ;; esac
printf '%s\n' "$HOST" | grep -Eq '^([a-zA-Z0-9_-]+(\.[a-zA-Z0-9_-]+)*\.?|\[[0-9a-fA-F:.]+\])(:[0-9]+)?$' ||
  die "面板地址只能包含协议、主机和可选端口"
if [ "$UPGRADE" = 1 ] || [ "$ALLOW" = 1 ]; then
  [ "$SCHEME" = https ] || die "升级和插件安装授权要求 HTTPS 或 WSS 面板"
fi

check_service_user() {
  props="$(systemctl show -p User -p DynamicUser "$SERVICE")" || die "无法确认 systemd 服务用户"
  printf '%s\n' "$props" | grep -Eq '^User=(root|0)?$' || die "授权安装插件需要 root 服务用户"
  if printf '%s\n' "$props" | grep -q '^DynamicUser=yes$'; then die "不能授权动态用户安装插件"; fi
}

if [ "$ALLOW" = 1 ]; then
  if [ "$UPGRADE" = 1 ]; then check_service_user; fi
  trusted_dir /usr/local/libexec
  trusted_dir /usr/local/libexec/nodepulse
  chmod 0755 /usr/local/libexec/nodepulse
fi

case "$(uname -m)" in
  x86_64|amd64) ASSET_ARCH=x86_64; PIN="$SHA256_X86_64" ;;
  aarch64|arm64) ASSET_ARCH=aarch64; PIN="$SHA256_AARCH64" ;;
  *) die "仅支持 x86_64 和 aarch64" ;;
esac

# 关闭自动跳转，先检查 Location 再发起下一次请求。只读取最后一段响应头，
# 避免把代理的 CONNECT 或 1xx 当成下载成功。下载地址和临时签名均不写日志。
get_asset() {
  headers="$BIN_STAGE/headers"
  ok=1
  if command -v curl >/dev/null 2>&1; then
    client=curl
    curl -q -g --proto '=https' --connect-timeout 10 --max-time 90 -fsS \
      --dump-header "$headers" -o "$2" "$1" || return 1
  elif command -v wget >/dev/null 2>&1; then
    client=wget
    # GNU Wget 在禁止自动跳转时对 302 返回非零，只允许读取其跳转地址。
    LC_ALL=C wget --no-config --no-netrc --no-hsts --max-redirect=0 --tries=1 \
      --timeout=30 --server-response -O "$2" "$1" 2>"$headers" || ok=0
  else
    die "需要 curl 或 GNU Wget"
  fi
  LC_ALL=C awk -v client="$client" -v ok="$ok" '
    client == "wget" && !/^  / {next}
    {sub(/\r$/, "")}
    $1 ~ /^HTTP\/[0-9.]+$/ {status=$2; locations=0; url=""; next}
    tolower($1) == "location:" {locations++; if (NF==2) url=$2}
    END {
      if (status=="200" && ok) exit 0
      if (status !~ /^(301|302|303|307|308)$/ || locations!=1 || url=="") exit 1
      print url
    }
  ' "$headers"
}

download() (
  unset TOKEN SERVER SERVER_ID HOST NODEPULSE_SERVER NODEPULSE_ID NODEPULSE_SERVER_ID
  unset FEATHERPROBE_SERVER FEATHERPROBE_ID FEATHERPROBE_SERVER_ID
  # 限制临时响应体积。不同 shell 的文件块大小为 512 或 1024 字节。
  ulimit -f 16384 || exit 1
  target="$(get_asset "$1" "$2")" || exit 1
  case "$target" in
    "") exit 0 ;;
    *[[:cntrl:]]*|*'#'*) exit 1 ;;
    https://release-assets.githubusercontent.com/*|https://objects.githubusercontent.com/*) ;;
    *) exit 1 ;;
  esac
  final="$(get_asset "$target" "$2")" || exit 1
  [ -z "$final" ]
)

verify_sha256() {
  expected="$(printf '%s' "$2" | tr A-F a-f)"
  [ "${#expected}" = 64 ] || die "无效的 SHA-256 摘要"
  case "$expected" in *[!0-9a-f]*) die "无效的 SHA-256 摘要" ;; esac
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$1" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$1" | awk '{print $1}')"
  elif command -v openssl >/dev/null 2>&1; then
    actual="$(openssl dgst -sha256 "$1" | awk '{print $NF}')"
  else
    die "需要 sha256sum、shasum 或 openssl"
  fi
  [ "$actual" = "$expected" ] || die "SHA-256 校验失败"
  info "SHA-256 校验通过"
}

# 临时文件和备份位于目标文件系统，替换用同目录树内的原子 rename。
BIN_STAGE=
CONF_STAGE=
UNIT_STAGE=
ROLLBACK=0
restore() {
  if [ -f "$1/old" ]; then mv -f "$1/old" "$2"; else rm -f "$2"; fi
}
cleanup() {
  rc=$?
  trap - EXIT HUP INT TERM
  set +e
  if [ "$ROLLBACK" = 1 ]; then
    echo "正在恢复原安装…" >&2
    failed=0
    restore "$BIN_STAGE" "$BIN_PATH" || failed=1
    if [ -n "$CONF_STAGE" ]; then restore "$CONF_STAGE" "$CONF_FILE" || failed=1; fi
    if [ -n "$UNIT_STAGE" ]; then
      restore "$UNIT_STAGE" "$SERVICE_FILE" || failed=1
      systemctl daemon-reload || failed=1
    fi
    if [ "$failed" != 0 ]; then
      echo "自动恢复失败，备份保留在 $BIN_STAGE $CONF_STAGE $UNIT_STAGE" >&2
      exit 1
    fi
    if [ -f "$SERVICE_FILE" ] && [ -f "$BIN_PATH" ]; then
      systemctl restart "$SERVICE" || echo "原文件已恢复，请检查服务状态" >&2
    fi
  fi
  for dir in "$BIN_STAGE" "$CONF_STAGE" "$UNIT_STAGE"; do
    if [ -n "$dir" ]; then rm -rf "$dir"; fi
  done
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
BIN_STAGE="$(mktemp -d "$BIN_DIR/.nodepulse.XXXXXXXX")"
TMP_BIN="$BIN_STAGE/new"
if [ "$UPGRADE" = 0 ] && [ -n "$LOCAL_BINARY" ]; then
  cp "$LOCAL_BINARY" "$TMP_BIN"
else
  URL="https://github.com/milo-dev-tools/featherprobe/releases/download/nodepulse-agent-v$AGENT_VERSION/nodepulse-agent-$ASSET_ARCH"
  info "正在从 GitHub Releases 下载 Agent v$AGENT_VERSION（$ASSET_ARCH）"
  download "$URL" "$TMP_BIN" || die "下载 Agent 失败"
fi
verify_sha256 "$TMP_BIN" "$PIN"
[ -z "$EXTRA_SHA256" ] || verify_sha256 "$TMP_BIN" "$EXTRA_SHA256"
chmod 0755 "$TMP_BIN"
"$TMP_BIN" --help >/dev/null 2>&1 || die "二进制无法运行，请检查架构和文件完整性"

if [ "$UPGRADE" = 0 ] || [ -n "$PERMISSION" ]; then
  CONF_STAGE="$(mktemp -d "$CONF_DIR/.nodepulse.XXXXXXXX")"
  if [ "$UPGRADE" = 1 ]; then
    awk -v value="$ALLOW" '
      /^[[:space:]]*(FEATHERPROBE|NODEPULSE)_PLUGIN_INSTALL[[:space:]]*=/ {
        if (!done++) { sub(/=.*/, "=" value); print }
        next
      }
      { print }
      END { if (!done) print "NODEPULSE_PLUGIN_INSTALL=" value }
    ' "$CONF_FILE" > "$CONF_STAGE/new"
  else
    cat > "$CONF_STAGE/new" <<EOF
NODEPULSE_SERVER=$SERVER
NODEPULSE_ID=$SERVER_ID
NODEPULSE_TOKEN=$TOKEN
NODEPULSE_INTERVAL=$INTERVAL
NODEPULSE_PLUGIN_INSTALL=$ALLOW
EOF
  fi
  chmod 0600 "$CONF_STAGE/new"
fi

if [ "$UPGRADE" = 0 ]; then
  UNIT_STAGE="$(mktemp -d "$SERVICE_DIR/.nodepulse.XXXXXXXX")"
  cat > "$UNIT_STAGE/new" <<EOF
[Unit]
Description=FeatherProbe Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
EnvironmentFile=$CONF_FILE
ExecStart=$BIN_PATH
Restart=always
RestartSec=3
MemoryMax=64M
CPUQuota=20%

[Install]
WantedBy=multi-user.target
EOF
  chmod 0644 "$UNIT_STAGE/new"
fi

if [ -f "$BIN_PATH" ]; then cp -p "$BIN_PATH" "$BIN_STAGE/old"; fi
if [ -n "$CONF_STAGE" ] && [ -f "$CONF_FILE" ]; then cp -p "$CONF_FILE" "$CONF_STAGE/old"; fi
if [ -n "$UNIT_STAGE" ] && [ -f "$SERVICE_FILE" ]; then cp -p "$SERVICE_FILE" "$UNIT_STAGE/old"; fi
ROLLBACK=1
mv -f "$TMP_BIN" "$BIN_PATH"
if [ -n "$CONF_STAGE" ]; then mv -f "$CONF_STAGE/new" "$CONF_FILE"; fi
if [ -n "$UNIT_STAGE" ]; then
  mv -f "$UNIT_STAGE/new" "$SERVICE_FILE"
  systemctl daemon-reload
  if [ "$ALLOW" = 1 ]; then check_service_user; fi
  systemctl enable "$SERVICE"
fi
systemctl restart "$SERVICE"
sleep 2
systemctl is-active --quiet "$SERVICE" || die "Agent 未能启动，请在本机查看服务日志"
ROLLBACK=0
# 原子替换仍针对 nodepulse-agent。别名只在服务启动后创建，不覆盖已有文件。
alias_path="$BIN_DIR/featherprobe-agent"
if [ ! -e "$alias_path" ] && [ ! -L "$alias_path" ]; then
  ln -s nodepulse-agent "$alias_path" || info "未能创建命令别名，仍可使用 nodepulse-agent"
fi
info "FeatherProbe Agent 已启动，插件安装授权为 $ALLOW。请回到面板检查连接。"
