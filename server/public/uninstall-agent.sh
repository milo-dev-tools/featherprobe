#!/bin/bash
# Fixed Linux removal helper, embedded verbatim by the Agent. The panel never
# supplies shell code, file names, unit names, executable URLs or glob patterns.
set +x
set -euo pipefail
umask 077
export LC_ALL=C PATH=/usr/sbin:/usr/bin:/sbin:/bin
mode=${1:-}
origin=${2:-}
id=${3:-}
job=${4:-}
[[ $EUID == 0 && $origin =~ ^https://[a-z0-9][a-z0-9.-]*(:[0-9]{1,5})?$ && $id =~ ^srv_[a-z0-9]{1,32}$ ]] ||
  { echo "请以 root 身份指定 HTTPS 面板和节点 ID。" >&2; exit 1; }
case "$mode" in
  remote|manual)
    [[ $# == 4 && $job =~ ^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$ ]] || exit 1
    IFS= read -r token && [[ $token =~ ^[a-f0-9]{64}$ ]] || exit 1
    command -v curl >/dev/null || { echo "需要 curl 确认本次卸载。" >&2; exit 1; }
    ;;
  local) [[ $# == 3 ]] || exit 1 ;;
  *) exit 1 ;;
esac

# The job credential only travels on stdin. A failed or replayed claim must
# never update someone else's in-progress job, even with a failure message.
post() {
  # Keep the HTTP code and a bounded response even for a refusal. Only match
  # known replies below; never print untrusted response content to the TTY.
  printf '{"server_id":"%s","job":"%s","token":"%s"%s}' "$id" "$job" "$token" "$2" |
    curl -q --proto '=https' --max-time 12 --max-filesize 65536 -s \
      -A 'FeatherProbe-Uninstall/1' -H 'content-type: application/json' \
      --data-binary @- -w '\n%{http_code}' "$origin/api/uninstall/$1" |
    tr '\000' '?' | head -c 65540
}
endpoint=reject
reason=unsafe_path
finish() {
  local rc=$? status=failed reply
  trap - EXIT HUP INT TERM
  if [[ $rc == 0 && $reason == ok ]]; then status=success; else rc=1; fi
  if [[ $mode != local && -n $endpoint ]]; then
    if ! reply=$(post "$endpoint" ",\"status\":\"$status\",\"reason\":\"$reason\"") ||
       [[ $reply != $'{"ok":true}\n200' ]]; then
      echo "面板未确认结果，请核对节点状态再处理面板记录。" >&2
      exit 1
    fi
  fi
  exit "$rc"
}
fail() { reason=$1; echo "卸载中止：$2" >&2; exit 1; }
trap finish EXIT
trap 'exit 1' HUP INT TERM

[[ -r /proc/self/cgroup ]] || fail unsafe_path "无法确认执行环境"
if [[ $mode == remote ]]; then
  grep -Eq "^[0-9]+:(name=systemd)?:/system.slice/featherprobe-uninstall-$job[.]service$" /proc/self/cgroup ||
    fail mismatch "需要独立的卸载服务"
elif grep -Eq '/(nodepulse|featherprobe)-agent[.]service(/|$)' /proc/self/cgroup; then
  fail busy "请使用独立 SSH 或 VPS 控制台"
fi
command -v systemctl >/dev/null || fail systemd "需要 systemd"
files=() stamps=() dirs=() services=()
exists() { [[ -e $1 || -L $1 ]]; }
owned() {
  local attr
  attr=$(stat -c '%u:%a' "$1") || fail unsafe_path "$1"
  case "$attr" in
    0:*[2367]?|0:*[2367]) fail unsafe_path "其他用户可写入 $1" ;;
    0:*) ;;
    *) fail unsafe_path "路径不归 root 所有 $1" ;;
  esac
}
directory() {
  [[ ! -L $1 && -d $1 ]] || fail unsafe_path "$1"
  owned "$1"
}
regular() {
  [[ ! -L $1 && -f $1 && ! -u $1 && ! -g $1 && $(stat -c %h "$1") == 1 ]] || fail unsafe_path "$1"
  owned "$1"
}
stamp() { stat -c '%d:%i:%u:%a:%h:%s:%y:%z' "$1"; }
queue() {
  local before
  before=$(stamp "$1") || fail unsafe_path "$1"
  files+=("$1")
  stamps+=("$before")
}
alias_file() {
  [[ -L $1 && $(stat -c '%u:%h' "$1") == 0:1 ]] || fail unsafe_path "$1"
  case "$(readlink "$1"; printf .)" in
    $'nodepulse-agent\n.'|$'/usr/local/bin/nodepulse-agent\n.') queue "$1" ;;
    *) fail unsafe_path "保留未知链接 $1" ;;
  esac
}
digest() {
  local sum
  sum=$(sha256sum "$1") || return 1
  printf '%s' "${sum%% *}"
}
for d in /usr /usr/local /usr/local/bin /etc /etc/systemd /etc/systemd/system; do directory "$d"; done
exec 9< /usr/local/bin
flock -n 9 || fail busy "已有安装或卸载任务"
if exists /usr/local/libexec; then directory /usr/local/libexec; fi

# Read only the fields produced by the installer. Do not source a service
# environment file or allow duplicate, quoted, or interleaved identities.
identity() {
  local ns=$1 cfg=$2 fields
  regular "$cfg"
  [[ $(stat -c %a "$cfg") == 600 && $(stat -c %s "$cfg") -le 16384 ]] || fail unsafe_path "$cfg"
  fields=$(awk -v p="${ns^^}_" '
    /^[[:space:]]*($|#)/ {next}
    index($0,p)!=1 || !/^[A-Z_0-9]+=[^[:cntrl:]]*$/ {bad=1; next}
    {k=substr($0,length(p)+1,index($0,"=")-length(p)-1); v=substr($0,index($0,"=")+1)
     if (++seen[k]>1 || k=="SERVER_ID") bad=1
     if (k=="SERVER") host=v
     if (k=="ID") id=v
     if (k=="TOKEN" && v ~ /^(fp|np)_[a-zA-Z0-9_-]+$/) auth=1
     if (k=="ALLOW_UNINSTALL") enabled=v }
    END {if (bad || !auth || host !~ /^(https|wss):\/\/[a-z0-9.:-]+\/?$/ ||
           id !~ /^srv_[a-z0-9]+$/ || enabled !~ /^[01]?$/) exit 1
         sub(/^wss:/,"https:",host); sub(/\/$/,"",host); print host,id,enabled}
  ' "$cfg") || fail mismatch "无法确认标准节点配置 $cfg"
  read -r panel node opted <<<"$fields"
}
binary() {
  regular "$1"
  [[ -x $1 && $(head -c 4 "$1") == $'\177ELF' ]] &&
    grep -Eq '(FEATHERPROBE|NODEPULSE)_SERVER' "$1" || fail unsafe_path "无法识别 Agent 程序"
}
unit_file() {
  local ns=$1 file=$2 actual expected
  regular "$file"
  # Exact standard root unit, with no extra ExecStop, Also or other hooks.
  actual=$(sed -e 's/^Description=NodePulse Agent$/Description=FeatherProbe Agent/' -e 's/^User=0$/User=root/' "$file")
  expected=$(cat <<UNIT
[Unit]
Description=FeatherProbe Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
EnvironmentFile=/etc/$ns/agent.env
ExecStart=/usr/local/bin/$ns-agent
Restart=always
RestartSec=3
MemoryMax=64M
CPUQuota=20%

[Install]
WantedBy=multi-user.target
UNIT
)
  [[ $actual == "$expected" ]] || fail unsafe_path "保留自定义服务 $file"
}
prop() { systemctl show -p "$2" --value "$1"; }
service() {
  local ns=$1 svc="$1-agent.service" unit="/etc/systemd/system/$1-agent.service" overrides
  local program="/usr/local/bin/$1-agent"
  binary "$program"
  unit_file "$ns" "$unit"
  overrides=$(prop "$svc" DropInPaths) || fail systemd "无法确认服务配置"
  [[ $(prop "$svc" FragmentPath) == "$unit" && $(prop "$svc" User) =~ ^(0|root)$ &&
     $(prop "$svc" NeedDaemonReload) == no && -z $overrides ]] ||
    fail systemd "请核对 $svc 的服务路径和覆盖配置"
  if [[ $2 == previous ]]; then
    [[ $(prop "$svc" ActiveState) == inactive && $(prop "$svc" UnitFileState) == disabled ]] ||
      fail busy "旧服务仍在使用"
  fi
  queue "$program"; queue "$unit"; queue "/etc/$ns/agent.env"
  dirs+=("/etc/$ns")
  services+=("$svc")
}

# A protected receipt is evidence of installer ownership, never permission to
# run the program. Match its content and its file name to the actual digest.
plugins() {
  local ns=$1 dir="/usr/local/libexec/$1" path name receipt hash marker data bytes
  exists "$dir" || return 0
  directory "$dir"
  dirs+=("$dir")
  marker=$dir/.media-managed
  if exists "$marker"; then
    regular "$marker"
    [[ ! -s $marker ]] || fail unsafe_path "保留非标准管理标记"
    queue "$marker"
  fi
  path=$dir/.featherprobe-ssh-summary-v1
  if exists "$path"; then
    regular "$path"
    case "$(digest "$path")" in
      9e247569a5f190f3cf742dc0f141ddcf7847dd1ce4564bb0fa9710f81c79a3ae|a556632fc0a1d481bc8bbf80654322f3a2bf71b630148ff92bb98c413c831351) queue "$path" ;;
      *) fail unsafe_path "采集器摘要不匹配" ;;
    esac
  fi
  for path in "$dir"/"$ns"-*; do
    name=${path##*/}
    [[ $name =~ ^$ns-[a-z][a-z0-9]*(-[a-z0-9]+)*$ && ${#name} -le 48 ]] || continue
    [[ $name != "$ns-ssh-summary" ]] || continue
    regular "$path"
    bytes=$(stat -c %s "$path")
    [[ $bytes -le 4194304 ]] || continue
    hash=$(digest "$path")
    if [[ $name == "$ns-media" ]]; then
      receipt="$dir/.media-$hash.json"
      if ! exists "$receipt" && exists "$marker"; then
        case "$hash" in
          a0f41629a36f00c8bc8406ebfd6600c82af353d5d075b9b8e818c2166288f3f3|d1ea53f4ebafd22077733fe736f39ba8ce2e1a80995b6bad26b38e1e01da2be7)
            queue "$path"; continue ;;
        esac
      fi
    else
      receipt="$dir/.$name-$hash.v11"
    fi
    # A binary placed by hand has no receipt. Never infer ownership by prefix.
    if ! exists "$receipt"; then continue; fi
    regular "$receipt"
    [[ $(stat -c %s "$receipt") -le 32897 ]] || fail unsafe_path "收据过大"
    data=$(tr -d '[:space:]' < "$receipt")
    [[ $(head -c 4 "$path") == $'\177ELF' && $data == *"\"sha256\":\"$hash\""* && $data =~ \"bytes\":$bytes[,}] &&
       $data =~ \"signature\":\"[0-9a-f]{128}\" ]] || fail unsafe_path "收据不匹配"
    if [[ $name != "$ns-media" ]]; then
      [[ $(head -n 1 "$receipt") =~ ^[a-f0-9]{128}$ && $data == *"\"id\":\"$name\""* ]] ||
        fail unsafe_path "插件收据不匹配"
    fi
    queue "$receipt"; queue "$path"
  done
}

current=0
legacy=0
found=0
old_id=
for ns in featherprobe nodepulse; do
  if ! exists "/etc/$ns"; then continue; fi
  directory "/etc/$ns"
  cfg=/etc/$ns/agent.env
  if ! exists "$cfg"; then continue; fi
  identity "$ns" "$cfg"
  found=1
  if [[ $panel != "$origin" ]]; then continue; fi
  if [[ $ns == nodepulse ]]; then
    old_id=$node
    if [[ $node == "$id" ]]; then legacy=1; fi
  elif [[ $node == "$id" ]]; then
    current=1
    if [[ $mode == remote && $opted != 1 ]]; then fail mismatch "未在本机授权远程卸载"; fi
  fi
done
if [[ $mode == remote && $current != 1 ]]; then fail mismatch "需要匹配的新版服务"; fi
if (( !found )); then fail not_installed "未找到标准安装"; fi
if (( !current && !legacy )); then fail mismatch "面板或节点 ID 不符"; fi

if (( current )); then
  service featherprobe primary
  marker=/etc/featherprobe/nodepulse-migration
  if exists "$marker"; then
    regular "$marker"
    [[ $(stat -c %a "$marker") == 600 && -n $old_id ]] &&
      printf '%s %s %s\n' "$old_id" "$id" "$(digest /etc/nodepulse/agent.env)" | cmp -s - "$marker" ||
      fail mismatch "原服务与迁移记录不一致"
    legacy=1
    queue "$marker"
  fi
  plugins featherprobe
fi
if (( legacy )); then
  if (( current )); then service nodepulse previous; else service nodepulse primary; fi
  if [[ -L /usr/local/bin/featherprobe-agent ]]; then alias_file /usr/local/bin/featherprobe-agent; fi
  plugins nodepulse
fi

# The migration helper may hold a private backup of an old command alias.
# A failed switch may have a full triplet of files. Never remove other IDs.
for backup in /usr/local/bin/.featherprobe-switch.????????; do
  [[ ${backup##*/} =~ ^[.]featherprobe-switch[.][A-Za-z0-9]{8}$ ]] || continue
  directory "$backup"
  [[ $(stat -c %a "$backup") == 700 ]] || fail unsafe_path "$backup"
  if exists "$backup/agent.env"; then
    identity featherprobe "$backup/agent.env"
    [[ $panel == "$origin" && $node == "$id" ]] || continue
    unit_file featherprobe "$backup/featherprobe-agent.service"
    binary "$backup/featherprobe-agent"
    queue "$backup/agent.env"; queue "$backup/featherprobe-agent.service"; queue "$backup/featherprobe-agent"
  elif (( !legacy )) || ! exists "$backup/alias"; then
    continue
  fi
  if (( legacy )) && exists "$backup/alias"; then alias_file "$backup/alias"; fi
  dirs+=("$backup")
done

# Only empty, private runtime markers are removable. Do not remove shared
# markers if a separate Agent may be using them.
if [[ ( $legacy == 1 || ! -e /etc/nodepulse/agent.env ) && ( $current == 1 || ! -e /etc/featherprobe/agent.env ) ]]; then
  for d in /run/featherprobe-benchmark /run/featherprobe-regionspeed /var/lib/featherprobe-benchmark; do
    exists "$d" || continue
    if [[ $d == /var/* ]]; then directory /var; directory /var/lib; else directory /run; fi
    directory "$d"
    if [[ $(stat -c %a "$d") == 700 ]]; then
      if exists "$d/run"; then fail busy "请先完成检测任务和临时目录清理"; fi
      dirs+=("$d")
    fi
  done
fi

unchanged() {
  local i
  for i in "${!files[@]}"; do
    [[ $(stamp "${files[i]}") == "${stamps[i]}" ]] || fail unsafe_path "文件在核对后发生变化"
  done
}
if [[ $mode != remote ]]; then
  if [[ $mode == manual ]]; then echo "卸载任务 ${job:0:8}，请与面板中的任务编号核对。" >&2; fi
  echo "将停止并卸载 ${services[*]}，清理配置、程序和受管插件。请先结束检测任务和终端会话。" >&2
  echo "目标面板 $origin。请输入完整节点 ID $id 确认，其他输入取消。" >&2
  IFS= read -r answer </dev/tty && [[ $answer == "$id" ]] || fail cancelled "未确认"
fi
unchanged
if [[ $mode != local ]]; then
  endpoint=
  response=$(post claim '') || {
    rc=$?
    fail mismatch "连接失败（curl $rc），本次未停止服务。请先核对面板任务状态，勿重复执行。"
  }
  case "$response" in
    $'claimed\n200') ;;
    $'{"error":"uninstall_ticket_invalid"}\n403'|$'{"error":"forbidden"}\n403')
      fail mismatch "面板拒绝本次卸载凭据（HTTP 403）。请核对任务编号，撤销仍在等待的命令并重新验证。服务未停止。" ;;
    $'{"error":"uninstall_request_invalid"}\n403'|$'{"error":"invalid origin"}\n403')
      fail mismatch "面板拒绝请求来源或地址（HTTP 403）。请核对 HTTPS 面板地址及代理转发设置。服务未停止。" ;;
    $'{"error":"unavailable"}\n409')
      fail mismatch "任务状态冲突（HTTP 409）。请查看面板中的授权、占用或执行状态，勿重复执行。" ;;
    *$'\n403')
      fail mismatch "未收到面板的确认（HTTP 403）。可能被网关或代理拦截，请检查 VPS 到面板的 HTTPS 访问。服务未停止。" ;;
    *)
      code=${response##*$'\n'}
      [[ $code =~ ^[0-9]{3}$ ]] || code=unknown
      fail mismatch "面板响应异常（HTTP $code）。本次未停止服务，请先核对面板任务状态。" ;;
  esac
  endpoint=result
fi
unchanged
reason=systemd
for svc in "${services[@]}"; do
  systemctl stop "$svc"
  systemctl disable "$svc"
  [[ $(prop "$svc" ActiveState) == inactive && $(prop "$svc" UnitFileState) == disabled ]] ||
    fail systemd "请检查 $svc 是否已停用"
done
unchanged
reason=cleanup_failed
for f in "${files[@]}"; do rm -- "$f"; done
systemctl daemon-reload
for f in "${files[@]}"; do
  if exists "$f"; then fail cleanup_failed "请核查剩余文件"; fi
done
for d in "${dirs[@]}"; do
  if ! rmdir "$d" 2>/dev/null; then echo "目录中仍有未接管的文件，请自行核对 $d" >&2; fi
done
reason=ok
echo "本机 Agent 及受管文件已移除，手动安装的组件与其他文件未清理。"
