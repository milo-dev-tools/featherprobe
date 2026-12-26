#!/bin/bash
# Compatibility wrapper for the panel-pinned FeatherProbe first installer.
# Run via the panel command. Never evaluate an old EnvironmentFile as shell code.
set +x
set -eu
umask 077
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
die() { echo "迁移已中止：$*" >&2; exit 1; }
[[ $EUID == 0 ]] || die "请使用 root"
installer=$1
mode=$2
shift 2
old=nodepulse-agent.service
new=featherprobe-agent.service
bin=/usr/local/bin/featherprobe-agent
legacy=/usr/local/bin/nodepulse-agent
cfg=/etc/nodepulse/agent.env
conf=/etc/featherprobe/agent.env
unit=/etc/systemd/system/featherprobe-agent.service
pin=8951908a9e845286890ade82b7302ef40837bcba44b1072503567cf5c135c55e

release_root=https://github.com/milo-dev-tools/featherprobe/releases/download/featherprobe-agent-v0.15.0/
# Newer verified releases carry their own installer digest in the panel
# command. Never derive that digest from an unverified installer or its URL.
if [[ ${1:-} == --release ]]; then
  [[ ${2:-} =~ ^[0-9]{1,8}\.[0-9]{1,8}\.[0-9]{1,8}$ && ${3:-} =~ ^[a-f0-9]{64}$ ]] || die "发布版本参数错误"
  pin=$3
  release_root="https://github.com/milo-dev-tools/featherprobe/releases/download/featherprobe-agent-v$2/"
  shift 3
fi

trusted() {
  [[ ! -L $1 ]] || die "拒绝符号链接 $1"
  case "$(stat -c '%u:%a' "$1")" in
    0:*[2367]?|0:*[2367]) die "其他用户可写入 $1" ;;
    0:*) ;;
    *) die "不可信的路径 $1" ;;
  esac
}
for d in /usr /usr/local /usr/local/bin /etc /etc/systemd /etc/systemd/system; do
  [[ -d $d ]] || die "缺少目录 $d"
  trusted "$d"
done
# Concurrent invocations must never share rollback state.
exec 9< /usr/local/bin
flock -n 9 || die "已有安装在进行"
if [[ -e /etc/featherprobe || -L /etc/featherprobe ]]; then trusted /etc/featherprobe; fi
marker=/etc/featherprobe/nodepulse-migration
for f in "$conf" "$unit" "$marker"; do
  [[ ! -e $f && ! -L $f ]] || die "已有新版配置 $f，请检查现有安装"
done
if [[ -L $bin ]]; then
  [[ $(stat -c %u "$bin") == 0 ]] || die "链接不属于 root"
  case "$(readlink "$bin"; printf .)" in
    $'nodepulse-agent\n.'|$'/usr/local/bin/nodepulse-agent\n.') ;;
    *) die "不是已知的 NodePulse 旧别名，保留原链接" ;;
  esac
elif [[ -e $bin || $mode == enroll ]]; then
  die "路径不符合旧版安装条件"
fi
switch=0
if [[ $mode != reissue || -L $bin || -e $legacy || -L $legacy || -e $cfg || -L $cfg || -e /etc/systemd/system/$old ]]; then
  [[ -f $legacy && -x $legacy ]] || die "未找到旧版 Agent"
  trusted "$legacy"
  switch=1
fi
work=$(mktemp -d /usr/local/bin/.featherprobe-switch.XXXXXXXX)
moved=0
stopped=0
started=0
complete=0
cleanup() {
  rc=$?
  trap - EXIT HUP INT TERM
  set +e
  if [[ $complete == 0 ]]; then
    if [[ $started == 1 ]]; then
      systemctl disable --now "$new" >/dev/null 2>&1
      if systemctl is-active --quiet "$new"; then
        echo "未能停止新版服务。备份保留在 $work，请检查服务状态。" >&2
        exit 1
      fi
      # Only these three previously absent files were created by this invocation.
      for f in "$unit" "$conf" "$bin"; do
        if [[ -f $f && ! -L $f ]]; then mv -T -- "$f" "$work/${f##*/}"; fi
      done
      systemctl daemon-reload
      echo "新版未能连接，已将本次安装文件移至 $work。" >&2
    fi
    if [[ $moved == 1 && ! -e $bin && ! -L $bin ]]; then
      mv -T -- "$work/alias" "$bin" || echo "请从 $work/alias 恢复原别名" >&2
    fi
    if [[ $stopped == 1 ]]; then
      systemctl start "$old" || echo "请检查旧服务 $old" >&2
    fi
  fi
  rm -f "$work/install.sh" "$work/agent"
  rmdir "$work" 2>/dev/null || :
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
cp -- "$installer" "$work/install.sh"
printf '%s  %s\n' "$pin" "$work/install.sh" | sha256sum -c - >/dev/null || die "安装器校验失败"

# Accept only the simple fields written by the original root systemd installer.
field() {
  awk -v name="NODEPULSE_$1" 'index($0,name "=")==1 { n++; value=substr($0,length(name)+2) }
    END { if (n>1) exit 1; if (n) print value }' "$cfg" || die "旧配置存在重复字段"
}
# A file name is only a local reminder. Do not execute these files, read
# sidecars, send a list to the panel, or treat an old file as a signed plugin.
list_previous() {
  local d=/usr/local/libexec/nodepulse f name
  [[ -d $d && ! -L /usr/local/libexec && ! -L $d ]] || return 0
  for f in "$d"/nodepulse-*; do
    name=${f##*/}
    if [[ -f $f && ! -L $f && $name =~ ^nodepulse-[a-z][a-z0-9-]{0,37}$ ]]; then
      printf '旧插件文件（仅供重新安装时参考）：%s\n' "$name"
    fi
  done
}
case "$mode" in
  migrate|reissue)
    [[ $1 =~ ^https://[a-z0-9.-]+(:[0-9]+)?$ && $2 =~ ^srv_[a-z0-9]+$ ]] || die "面板或节点参数错误"
    command -v journalctl >/dev/null || die "需要 journalctl 确认新版连接"
    if grep -qE '/nodepulse-agent[.]service(/|$)' /proc/self/cgroup; then
      die "请使用独立 SSH 或 VPS 控制台，不能在原面板终端执行"
    fi
    if [[ $switch == 1 ]]; then
      trusted /etc/nodepulse
      trusted "$cfg"
      [[ -f $cfg && $(stat -c %a "$cfg") == 600 ]] || die "旧配置应为 root 专用的 0600 文件"
      [[ $(systemctl show -p User --value "$old") =~ ^(root|0)$ ]] || die "仅支持标准 root 服务"
      [[ $(systemctl show -p FragmentPath --value "$old") == /etc/systemd/system/nodepulse-agent.service ]] || die "请检查旧服务路径"
      server=$(field SERVER)
      [[ ${server%/} == "$1" || ${server%/} == "wss://${1#https://}" ]] || die "旧节点所属面板不符"
      old_hash=$(sha256sum "$cfg")
      previous=$(field ID)
      [[ $previous =~ ^srv_[a-z0-9]+$ ]] || die "原节点 ID 无效"
      list_previous
    fi
    if [[ $mode == migrate ]]; then
      [[ $# == 2 && $previous == "$2" ]] || die "旧节点 ID 不符，请复制对应服务器的迁移命令"
      token=$(field TOKEN)
      [[ $token =~ ^(np|fp)_[A-Za-z0-9_-]{20,128}$ ]] || die "旧令牌格式错误"
      interval=$(field INTERVAL)
      [[ $interval =~ ^[0-9]{1,6}$ ]] || die "原上报间隔无效"
      permission=$(field PLUGIN_INSTALL)
    else
      [[ $# == 4 && $3 =~ ^[25]$ && $4 =~ ^[01]$ ]] || die "请重新复制安装命令"
      IFS= read -r token && [[ $token =~ ^fp_[A-Za-z0-9_-]{20,128}$ ]] || die "请重新生成安装命令"
      interval=$3
      permission=$4
      if [[ $switch == 1 ]]; then
        echo "即将停止旧服务（原节点 $previous），并以新节点 $2 接入 $1。" >&2
        echo "请先核对节点。仅当原节点已从面板删除且本机任务已结束时输入 YES，其他输入取消。" >&2
        IFS= read -r consent </dev/tty && [[ $consent == YES ]] || die "未确认切换，旧服务保持原状"
      fi
    fi
    args=(--server "$1" --id "$2" --interval "$interval")
    case "$permission" in
      1) args+=(--allow-plugin-install) ;;
      0|"") ;;
      *) die "旧版插件权限无效" ;;
    esac
    # Finish downloading and checking the pinned release before stopping anything.
    case "$(uname -m)" in
      x86_64|amd64) arch=x86_64 ;;
      arm64|aarch64) arch=aarch64 ;;
      *) die "不支持此架构" ;;
    esac
    hash=$(awk -F= -v k="SHA256_${arch^^}" '$1==k {print $2}' "$work/install.sh")
    curl -q -fsSL --proto '=https' --proto-redir '=https' --max-redirs 1 --max-time 90 \
      "${release_root}featherprobe-agent-$arch" -o "$work/agent"
    printf '%s  %s\n' "$hash" "$work/agent" | sha256sum -c - >/dev/null || die "二进制校验失败"
    chmod 0700 "$work/agent"
    "$work/agent" --help >/dev/null 2>&1 || die "二进制无法运行"
    ;;
  enroll) [[ ${1:-} == --server ]] || die "需要首次安装参数" ;;
  *) die "未知操作" ;;
esac
if [[ -L $bin ]]; then
  mv -T -- "$bin" "$work/alias"
  moved=1
fi
if [[ $mode == migrate || $mode == reissue ]]; then
  if [[ $switch == 1 ]] && systemctl is-active --quiet "$old"; then
    stopped=1
    systemctl stop "$old"
  fi
  FEATHERPROBE_TOKEN="$token" FEATHERPROBE_BINARY="$work/agent" bash "$work/install.sh" "${args[@]}"
  unset token
  started=1
  # is-active alone only tells us the process started, not that the Hub accepted it.
  connected=0
  for ((i=0; i<25; i++)); do
    pid=$(systemctl show -p MainPID --value "$new")
    if [[ $pid =~ ^[1-9][0-9]*$ ]] && journalctl -b -u "$new" "_PID=$pid" --no-pager -o cat 2>/dev/null | grep -qF "connected to $1"; then
      connected=1
      break
    fi
    sleep 1
  done
  [[ $connected == 1 ]] || die "未确认面板连接，将回退本次安装"
  if [[ $switch == 1 ]]; then
    systemctl disable "$old"
    # Bind the previous installation to this exact, verified switch. Retain
    # just enough information to recognize it at uninstall, never the token.
    if [[ $(sha256sum "$cfg") != "$old_hash" ]] ||
       ! (set -C; printf '%s %s %s\n' "$previous" "$2" "${old_hash%% *}" > "$marker"); then
      echo "迁移成功，但无法记录旧服务归属。卸载时请单独核对旧服务。" >&2
    fi
  fi
  echo "已连接面板。插件安装授权为 ${permission:-0}。"
  if [[ $switch == 1 ]]; then echo "旧插件文件已保留，请在商店按需重新安装。"; fi
else
  bash "$work/install.sh" "$@"
  echo "首次安装已完成。旧服务保持原状，请在确认新节点在线后自行停用旧服务。"
fi
complete=1
if [[ $moved == 1 ]]; then echo "旧别名已备份在 $work/alias"; fi
