#!/bin/bash
# Linux only. Run as root in a disposable Linux container, or in an unprivileged
# user namespace: unshare --user --map-root-user bash tests/uninstall.sh
# No host /proc, /dev, mounts, credentials, live units, or networking in the jail.
set -euo pipefail
[[ $(uname -s) == Linux && $EUID == 0 ]] || { echo "Linux root namespace required" >&2; exit 1; }
cd "$(dirname "$0")/.."
jail=$(mktemp -d)
trap 'rm -rf -- "$jail"' EXIT
mkdir -p "$jail"/{bin,dev,tmp,proc/self,usr/local/bin,usr/bin,usr/local/libexec,etc/systemd/system,run,var/lib}
cp server/public/uninstall-agent.sh "$jail/helper"
# Copy only the shell, ordinary file utilities, and their libraries.
for cmd in bash awk cat chmod cmp cp flock grep head ln mkdir mv readlink rm rmdir sed sha256sum stat touch tr; do
  src=$(type -P "$cmd")
  cp -L "$src" "$jail/bin/$cmd"
  if command -v ldd >/dev/null; then
    while read -r lib; do
      mkdir -p "$jail${lib%/*}"
      cp -L "$lib" "$jail$lib"
    done < <(ldd "$src" 2>/dev/null | awk '{for(i=1;i<=NF;i++) if ($i ~ /^\//) print $i}')
  fi
done
# Minimal Alpine VM fixtures can have musl and no ldd.
for lib in /lib/ld-musl-*.so.1 /usr/lib/libreadline.so.* /usr/lib/libncursesw.so.*; do
  if [[ -f $lib ]]; then mkdir -p "$jail${lib%/*}"; cp -L "$lib" "$jail$lib"; fi
done
ln -s bash "$jail/bin/sh"
echo 'standard fixture' > "$jail/is-test"
cat > "$jail/bin/systemctl" <<'SYSTEM'
#!/bin/bash
echo "$*" >> /calls
case $1 in
  show)
    case $3 in
      FragmentPath) echo "/etc/systemd/system/$5";;
      User) echo root;;
      NeedDaemonReload) echo no;;
      DropInPaths) if [[ -e /custom ]]; then echo custom; fi;;
      ActiveState) if [[ -e "/$5.running" ]]; then echo active; else echo inactive; fi;;
      UnitFileState) if [[ -e "/$5.enabled" ]]; then echo enabled; else echo disabled; fi;;
    esac ;;
  stop) [[ ! -f /busy ]] || exit 1; rm -f "/$2.running";;
  disable) rm -f "/$2.enabled";;
  daemon-reload) ;;
  *) exit 1;;
esac
SYSTEM
cat > "$jail/bin/curl" <<'HTTPS'
#!/bin/bash
set -eu
payload=$(cat)
[[ $* != *"$(cat /ticket)"* && ${!#} == https://example.invalid/api/uninstall/* ]] || exit 2
echo "${!#}" >> /calls
[[ $payload == *'"token":"'$(cat /ticket)'"'* && $payload != *fp_fake* ]] || exit 1
case ${!#} in
  */claim)
    if [[ ! -e /claim-case ]]; then printf 'claimed\n200'; exit 0; fi
    case $(cat /claim-case) in
      invalid) printf '{"error":"uninstall_ticket_invalid"}\n403' ;;
      edge) printf '<html>private-page\naccess denied</html>\n403' ;;
      denied) printf 'claimed\n403' ;;
      conflict) printf '{"error":"unavailable"}\n409' ;;
      transport) printf '\n000'; exit 7 ;;
      truncated) printf 'claimed\n200'; exit 18 ;;
      page) printf '<html>private-page</html>\n200' ;;
      *) exit 2 ;;
    esac ;;
  */reject|*/result)
    if [[ -e /lost ]]; then exit 1; fi
    printf '%s' "$payload" > /receipt
    printf '{"ok":true}\n200' ;;
  *) exit 1 ;;
esac
HTTPS
# The helper searches /usr/bin before /bin. Catch attempted removals even
# of nonexistent files, without changing the jail's real fixture utilities.
cat > "$jail/usr/bin/rm" <<'REMOVE'
#!/bin/bash
if [[ -e /claim-case ]]; then echo rm >> /calls; exit 1; fi
exec /bin/rm "$@"
REMOVE
chmod 755 "$jail/bin/"{systemctl,curl} "$jail/usr/bin/rm"
cat > "$jail/check" <<'CHECK'
set -Eeuo pipefail
[[ $(cat /is-test) == 'standard fixture' && ! -e /proc/1 ]] || exit 1
trap 'echo "FAILED at line $LINENO"; cat /log /calls' ERR
origin=https://example.invalid
job=00000000-0000-4000-8000-000000000000
printf '%064d\n' 1 > /ticket
printf '0::/system.slice/featherprobe-uninstall-%s.service\n' "$job" >/proc/self/cgroup
touch /dev/null /calls /log
fixture() {
  local ns=$1 id=$2 prog="/usr/local/bin/$1-agent" svc="$1-agent.service"
  mkdir -p "/etc/$ns" "/usr/local/libexec/$ns"
  printf '\177ELFTEST FEATHERPROBE_SERVER' > "$prog"
  chmod 755 "$prog"
  cat > "/etc/$ns/agent.env" <<CONF
${ns^^}_ID=$id
${ns^^}_TOKEN=fp_fake_never_expose
${ns^^}_SERVER=wss://example.invalid/
${ns^^}_PLUGIN_INSTALL=1
${ns^^}_ALLOW_UNINSTALL=1
CONF
  chmod 600 "/etc/$ns/agent.env"
  cat > "/etc/systemd/system/$svc" <<UNIT
[Unit]
Description=FeatherProbe Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
EnvironmentFile=/etc/$ns/agent.env
ExecStart=$prog
Restart=always
RestartSec=3
MemoryMax=64M
CPUQuota=20%

[Install]
WantedBy=multi-user.target
UNIT
  touch "/$svc.enabled" "/$svc.running"
}
run() {
  : >/calls
  : >/receipt
  local expect=$1 mode=$2 id=$3 rc=0
  args=("$mode" "$origin" "$id")
  if [[ $mode != local ]]; then args+=("$job"); fi
  bash /helper "${args[@]}" </ticket >/log 2>&1 || rc=$?
  ! grep -Eq "$(cat /ticket)|fp_fake" /log /calls || exit 1
  if [[ $expect == denied ]]; then
    ! grep -Eq 'uninstall_ticket_invalid|unavailable|private-page|access denied|claimed|<html>' /log || exit 1
  fi
  if [[ $expect == ok ]]; then [[ $rc == 0 ]]; else [[ $rc != 0 ]]; fi
  if [[ $mode == local ]]; then
    ! grep -q https: /calls || exit 1
  elif [[ $expect != denied && $expect != lost ]]; then
    grep -q "\"reason\":\"$expect\"" /receipt
  fi
  if [[ $expect != ok && $expect != lost && $expect != systemd ]]; then
    ! grep -q '^stop ' /calls || exit 1
  fi
  if [[ $expect != denied ]]; then echo "PASS $mode $expect"; fi
}
fixture nodepulse srv_old
old=/usr/local/bin/nodepulse-agent
bin=/usr/local/bin/featherprobe-agent
ln -s nodepulse-agent "$bin"
echo srv_old > /dev/tty
run mismatch manual srv_wrong
run mismatch remote srv_old
echo NO > /dev/tty
run cancelled manual srv_old
echo srv_old > /dev/tty
denied_claim() {
  echo "$1" >/claim-case
  run denied manual srv_old
  [[ ! -s /receipt && $(grep -c '^https:' /calls) == 1 ]]
  grep -Fxq "$origin/api/uninstall/claim" /calls
  ! grep -Eq '^(stop |disable |daemon-reload|rm$)' /calls || exit 1
  [[ -f $old && -L $bin && -f /etc/nodepulse/agent.env && -f /etc/systemd/system/nodepulse-agent.service ]]
  [[ -f /nodepulse-agent.service.running && -f /nodepulse-agent.service.enabled ]]
  grep -Fq "$2" /log
  if [[ $# == 3 ]]; then grep -Fq "$3" /log; fi
  echo "PASS manual claim $1"
}
denied_claim invalid '面板拒绝'
denied_claim edge '未收到面板的确认' 403
denied_claim denied '未收到面板的确认' 403
denied_claim conflict '任务状态冲突'
denied_claim transport '连接失败'
denied_claim truncated '连接失败'
denied_claim page '响应异常'
mv /claim-case /busy
run systemd manual srv_old
[[ -f $old && -L $bin && -f /etc/nodepulse/agent.env ]]
rm /busy "$bin"
ln -s /is-test "$bin"
run unsafe_path manual srv_old
[[ -e /is-test && -L $bin ]]
rm "$bin"
ln -s "$old" "$bin"
run ok manual srv_old
[[ ! -e $old && ! -L $bin && ! -e /etc/nodepulse && ! -e /etc/systemd/system/nodepulse-agent.service ]]
fixture nodepulse srv_legacy
fixture featherprobe srv_current
cfg=/etc/featherprobe/agent.env
echo 'FEATHERPROBE_ID=srv_shadow' >> "$cfg"
run mismatch remote srv_current
sed -i '$d' "$cfg"
sed -i 's/ALLOW_UNINSTALL=1/ALLOW_UNINSTALL=0/' "$cfg"
run mismatch remote srv_current
sed -i 's/ALLOW_UNINSTALL=0/ALLOW_UNINSTALL=1/' "$cfg"
touch /custom
run systemd remote srv_current
rm /custom
dir=/usr/local/libexec/featherprobe
mv "$dir" /backup
ln -s /backup "$dir"
run unsafe_path remote srv_current
rm "$dir"
mv /backup "$dir"
ln "$bin" /hardlink
run unsafe_path remote srv_current
rm /hardlink
touch "$dir/featherprobe-local" "$dir/featherprobe-ssh-summary" "$dir/.media-managed"
printf '\177ELFtest' > "$dir/featherprobe-load"
hash=$(sha256sum "$dir/featherprobe-load"); hash=${hash%% *}
receipt="$dir/.featherprobe-load-$hash.v11"
echo invalid >"$receipt"
run unsafe_path remote srv_current
printf '%0128d\n{"manifest":{"id":"featherprobe-load","sha256":"%s","bytes":8,"signature":"%0128d"}}\n' 0 "$hash" 0 > "$receipt"
run ok remote srv_current
[[ -f $old && ! -e $bin && ! -e $cfg && ! -e "$receipt" && ! -e "$dir/featherprobe-load" ]]
[[ ! -e "$dir/.media-managed" && -e "$dir/featherprobe-local" && -e "$dir/featherprobe-ssh-summary" ]]
fixture featherprobe srv_again
sha=$(sha256sum /etc/nodepulse/agent.env)
printf 'srv_legacy srv_again %s\n' "${sha%% *}" >/etc/featherprobe/nodepulse-migration
chmod 600 /etc/featherprobe/nodepulse-migration
run busy remote srv_again
rm /nodepulse-agent.service.{running,enabled}
mkdir -m 700 /usr/local/bin/.featherprobe-switch.12345678
ln -s nodepulse-agent /usr/local/bin/.featherprobe-switch.12345678/alias
run ok remote srv_again
[[ ! -e $old && ! -e $bin && ! -e /etc/nodepulse && ! -e /etc/featherprobe && ! -e /usr/local/bin/.featherprobe-switch.12345678 ]]
fixture nodepulse srv_deleted
echo srv_deleted >/dev/tty
run ok local srv_deleted
[[ ! -e $old ]]
fixture featherprobe srv_failed
touch /lost
run lost remote srv_failed
[[ ! -e $bin ]]
echo "Isolated uninstall checks passed"
CHECK
chroot "$jail" /bin/bash /check
