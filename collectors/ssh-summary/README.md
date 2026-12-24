# SSH 失败登录统计

「系统性能诊断」0.2.0、0.2.1 和「安全巡检」0.2.0 共用同一台服务器上的采集器，支持按需统计 SSH 登录失败记录。**此功能默认关闭**，仅做普通检测时无需安装采集器。支持商店管理的 Agent 可自动下载安装，无需登录 VPS、填写摘要或重启服务。

## 在商店安装和卸载

1. 在插件商店打开「系统性能诊断」或「安全巡检」，选择目标服务器，核对名称和 ID。请先安装主插件。系统性能诊断 0.2.1 的 SSH 统计需要 Agent 0.13.0。新装的主插件可以保持停用。
2. 在同一页面点「安装采集器」，用 Telegram 或验证器动态码确认。Agent 自动按架构下载官方文件，校验后安装并上报。看到「已安装」即可。安装过程不会读取认证日志。
3. 在服务器页打开对应插件并启用，在「SSH 登录失败统计」点「验证并统计」。每次统计都需要新的授权。结果仅发起操作的登录会话可短时查看，不能导出或分享。
4. 不再使用时，在同一商店页面点「卸载采集器」并验证。即使已停用或卸载主插件，仍可移除商店安装的采集器。停用或卸载其中一个插件只会关闭该入口。卸载商店采集器会同时影响两个入口，保留系统日志。

商店安装要求面板与 Agent 都支持该功能（Agent 0.11.0 起），节点通过 WSS 连接且已允许面板安装插件。Agent 0.9.0、0.10.0 可在系统性能诊断中沿用已有本机配置，不支持商店安装。若节点已有本机配置，面板不会接管或覆盖它。动态码和 Telegram 可在面板的登录安全设置中配置。

Agent 从已发布的 [0.10.0 附件](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-agent-v0.10.0)下载采集器，按[内置文件长度和 SHA-256](../../agent/src/plugins/management/install/collector.rs)验证。在可信目录暂存，校验主插件签名和版本后原子安装到 `/usr/local/libexec/nodepulse/.featherprobe-ssh-summary-v1`。面板不能指定路径、下载地址或校验值。安装后程序不常驻。若连接中断，重新上线后以最新清单为准。

## 统计范围

每次只读当前 `/var/log/auth.log`，找不到时再查 `/var/log/secure`。采集器检查文件末尾最多 1 MiB，按完整日志行统计 OpenSSH 的 `Failed password` 和 `Failed publickey`。数字表示匹配的行数，不能据此推算失败会话数、独立来源数或最近 24 小时总数。轮转文件、压缩文件和 journald 不在本次范围。

- 支持传统 syslog 和 ISO 时间戳开头的日志，要求有主机名和 `sshd`、`sshd-session` 或 `sshd-auth` 程序标记。忽略未以换行结尾的记录、超过 4096 字节的行和截断开头的第一行。
- 结果只有操作名、两种计数、读取字节数和文件是否超过 1 MiB。没有完整可识别的 SSH 记录时显示“未检查”。找到 SSH 记录且没有两种失败行时，计数才为零。
- 只接受 root 所有的普通日志文件，例如模式 0600 或 0640。目录必须归 root 所有且组和其他用户不可写。不接受软链接、硬链接、设备或 FIFO。部分发行版使用 `syslog:adm` 的日志或 0775 的 `/var/log`，本版会返回 `unavailable`。请保留系统的原始权限和日志策略。

## 兼容已有本机配置

<details>
<summary>自管采集器的维护说明，使用商店时可跳过</summary>

先将面板更新到支持高级权限的版本，并[升级目标节点的 Agent](https://github.com/milo-dev-tools/featherprobe/blob/main/README.md#升级-agent)。Agent 需以 root 运行，通过 WSS 连接面板。在插件商店为目标节点安装「系统性能诊断」0.2.0 或「安全巡检」0.2.0（安全巡检入口需 Agent 0.11.0 或更高版本），回到该服务器的插件页启用它。请先在面板设置中配置 TOTP 或 Telegram 验证。

### 下载并校验

[Agent 0.10.0 发布页](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-agent-v0.10.0)提供 [Linux x86_64](https://github.com/milo-dev-tools/featherprobe/releases/download/nodepulse-agent-v0.10.0/featherprobe-ssh-summary-x86_64) 和 [Linux ARM64](https://github.com/milo-dev-tools/featherprobe/releases/download/nodepulse-agent-v0.10.0/featherprobe-ssh-summary-aarch64) 两个附件及各自的 `.sha256` 校验文件。先从可信源码核对[发布清单](../../server/src/release-lock.json)中的版本和摘要，例如 `collectors["featherprobe-ssh-summary-x86_64"].sha256`。仅凭同一次下载的校验文件无法确认来源。

以下命令用于首次安装。请在目标 VPS 的独立 root 会话执行，使用 Linux 的 curl、sha256sum 和 GNU coreutils。命令核对安装目录和文件摘要，遇到同名文件会停止，不会修改 Agent 配置或重启服务。

```sh
sh <<'SH'
set -eu
umask 077
test "$(id -u)" = 0
case "$(uname -m)" in
  x86_64|amd64)
    arch=x86_64
    expected=a556632fc0a1d481bc8bbf80654322f3a2bf71b630148ff92bb98c413c831351 ;;
  aarch64|arm64)
    arch=aarch64
    expected=9e247569a5f190f3cf742dc0f141ddcf7847dd1ce4564bb0fa9710f81c79a3ae ;;
  *) echo "不支持当前架构" >&2; exit 1 ;;
esac
dir=/usr/local/libexec/nodepulse
for path in / /usr /usr/local /usr/local/libexec "$dir"; do
  test -d "$path"
  test ! -L "$path"
  case "$(stat -c '%u:%a' "$path")" in
    0:*[2367]?|0:*[2367]) exit 1 ;;
    0:*) ;;
    *) exit 1 ;;
  esac
done
dest="$dir/featherprobe-ssh-summary"
test ! -e "$dest"
test ! -L "$dest"
tmp=$(mktemp -d "$dir/.ssh-summary.XXXXXXXX")
trap 'rm -f "$tmp/collector"; rmdir "$tmp"' EXIT
url=https://github.com/milo-dev-tools/featherprobe/releases/download/nodepulse-agent-v0.10.0
curl -q -fsSL --proto '=https' --proto-redir '=https' --max-redirs 1 \
  --connect-timeout 10 --max-time 90 --max-filesize 1048576 \
  -o "$tmp/collector" "$url/featherprobe-ssh-summary-$arch"
printf '%s  %s\n' "$expected" "$tmp/collector" | sha256sum -c -
install -o root -g root -m 0755 -T "$tmp/collector" "$dest"
printf 'FEATHERPROBE_SSH_SUMMARY_SHA256=%s\n' "$expected"
SH
```

### 授权和验证

1. 将命令最后输出的 `FEATHERPROBE_SSH_SUMMARY_SHA256=...` 一行写入 `/etc/nodepulse/agent.env`。保留原有配置和 0600 权限。兼容 `NODEPULSE_SSH_SUMMARY_SHA256`，新前缀优先，只需配置一个。该文件还包含节点令牌，请勿公开文件内容。
2. 结束正在运行的检测和面板终端会话，在独立会话执行 `systemctl restart nodepulse-agent`。节点重连时核对采集器，校验通过才上报 `plugin_ssh_summary_v1`。
3. 打开「服务器 → 系统性能诊断（或安全巡检）→ 检测与报告 → SSH 登录失败统计」，点「验证并统计」。每次需新的 TOTP 或 Telegram 确认。结果仅供发起操作的登录会话在任务创建后 60 秒内查询，不写入普通报告，不能导出或分享。

### 撤销

从服务环境中删除 `FEATHERPROBE_SSH_SUMMARY_SHA256` 和 `NODEPULSE_SSH_SUMMARY_SHA256` 两种配置。结束检测和面板终端会话后，执行 `systemctl restart nodepulse-agent`。确认重连后统计入口已禁用，再按需移除 `/usr/local/libexec/nodepulse/featherprobe-ssh-summary`。停用或卸载发起插件只关闭其入口（另一已启用插件仍可统计），但保留了本机对采集器的授权。

### 从源码构建（可选）

在受信构建机上从仓库根目录执行。为目标 VPS 选择 `x86_64-unknown-linux-musl` 或 `aarch64-unknown-linux-musl`。使用已安装目标工具链的 Rust 与 Cargo。

```sh
target=x86_64-unknown-linux-musl
cargo test --locked --manifest-path collectors/ssh-summary/Cargo.toml
cargo build --locked --release --target "$target" --manifest-path collectors/ssh-summary/Cargo.toml
sha256sum "${CARGO_TARGET_DIR:-collectors/ssh-summary/target}/$target/release/featherprobe-ssh-summary"
```

自行构建时，传输该程序后用构建机输出的 SHA-256 复核。将已验证的程序以 root 属主、root 属组、0755 权限安装到上文的固定路径，并按「授权和验证」配置本次构建的摘要。

</details>

## 执行边界

Agent 每次重新校验本机授权的采集器文件和已启用的发起插件签名包，限定为已审核的系统性能诊断 0.2.1（描述摘要 `9f3523fd6454d31c60b0661363865c0da7e9817ff6b3de4047133ed57a9307db`）、系统性能诊断 0.2.0（描述摘要 `2014c4986af2da92daa3c4f7e45e6b145f23fbe4e5cc008ac15c604430c2edaa`）或安全巡检 0.2.0（描述摘要 `82a4787c71d2355a14487939cfc5c164123a74b91d688fe817a2d7ff97fef47e`）。只有固定采集器取得只读标准输入。普通插件不参与此操作，也不能声明此权限。采集器不接受命令行参数，以 UID/GID 65534 和禁网过滤器运行，限时 5 秒，地址空间上限 8 MiB，标准输出最多 256 字节，间隔至少 60 秒。每次退出后由 Agent 回收。

文件先通过 [Linux 的 O_PATH 和 O_NOFOLLOW](https://man7.org/linux/man-pages/man2/open.2.html) 检查，再通过描述符打开同一文件。采集器在读取前通过 [PR_SET_DUMPABLE](https://man7.org/linux/man-pages/man2/PR_SET_DUMPABLE.2const.html) 关闭进程转储。

## 隔离验证

在无外网的临时 Linux 虚拟机中准备固定路径、受信摘要及已签名的系统性能诊断 0.2.0，使用合成日志，勿替换真实主机的系统文件。以下样本包括一行密码失败和两行公钥失败。

```text
Dec 22 12:21:14 host sshd[1]: Failed password for invalid user example
Dec 22 12:24:14 host sshd[2]: Failed publickey for example
2026-12-22T12:33:33+08:00 host sshd-session[3]: Failed publickey for example
```

按 Agent 测试要求准备本地插件制品，用 `cargo test --no-run` 构建 Linux 测试程序并传入虚拟机。运行 `FP_OFFLINE_SSH_TEST=ok ./agent-tests --ignored signed_ssh_summary_in_offline_vm` 验证实际采集、结果校验、重复请求、忙碌、重连限频和取消。移除插件、停用插件、移除日志或清除摘要后，分别将期望值换成 `not_installed`、`disabled`、`unavailable` 或 `policy_denied` 再执行。

验证商店流程时，向独立的临时 Linux 虚拟机提供同架构的签名主插件 `/load`、凭据 `/receipt`（依次拼接 `plugin.json.sig` 和 `plugin.json`）、0.10.0 官方采集器 `/payload` 和合成的 `/var/log/auth.log`。使用 `FEATHERPROBE_PLUGIN_INSTALL=1 FP_OFFLINE_SSH_STORE=1 ./agent-tests --ignored signed_ssh_store_in_offline_vm`，覆盖断线、篡改、默认停用、启用后读取、卸载和原有配置保护。测试构建只替换下载流，发布版没有本地载入开关。使用 `/security`、`/security-receipt` 和 `signed_ssh_store_security_in_offline_vm` 可复测安全巡检入口。
