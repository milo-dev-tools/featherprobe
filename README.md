# FeatherProbe 羽毛探针 · Agent 和插件

这里是 Linux x86_64 和 aarch64 发行版对应的源码。请从 [GitHub Releases](https://github.com/milo-dev-tools/featherprobe/releases) 选择组件和版本。为兼容现有节点，版本标签、二进制文件名和插件 ID 保留 `nodepulse-` 前缀。每个标签固定一份源码。安装器和 Agent 都使用固定版本的下载地址。

| 组件 | 版本标签 |
| --- | --- |
| Agent | `nodepulse-agent-v0.13.0` |
| 插件 | `nodepulse-<插件名>-v<版本号>` |

## 校验和安装

服务器面板生成安装命令。命令在运行 `install.sh` 前检查 SHA-256，脚本内置两个架构的 Agent 摘要。手动操作时，把下载的安装脚本与本标签中的 [install.sh](install.sh) 和[发布清单](server/src/release-lock.json) 比对，核查内容后再执行。升级保留本机连接配置和插件授权，会重启 Agent。请先结束正在使用的终端和检测任务。

每个 Release 含 `SHA256SUMS`。完整下载发布附件后，运行 `sha256sum -c SHA256SUMS` 可检查文件一致性。Agent 使用编译时固定的 Ed25519 公钥验证 Linux 插件签名。通用插件还需通过描述签名及摘要检查。公钥见 [Media](plugins/media/release-key.hex) 和 [通用插件](plugins/generic-release-key.hex)。核验时应使用已信任的源码或公钥副本。

## 本批插件

请先更新配套面板。测试覆盖了隔离环境中的签名、执行和升级流程，公网连通性及第三方限流以所在网络为准。

- [`nodepulse-trinet-v0.1.0`](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-trinet-v0.1.0) 全国三网质量，仅限获准的个人测试与研究。对 Zstatic 固定测试点测量 TCP 建连，结果仅反映本次样本，不能推断丢包率或运营商整体服务质量。需 Agent 0.13.0 和新版面板，手动运行。

- [`nodepulse-tcproute-v0.1.0`](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-tcproute-v0.1.0) TCP 回程线路检测。需 Agent 0.13.0 和新版面板。仅限获准的个人测试与研究。默认关闭 TCP 代测，须在节点显式授权。只使用固定测试点，路由和 AS 仅供参考。

- [`nodepulse-mailcheck-v0.1.0`](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-mailcheck-v0.1.0) 邮件可用性。需 Agent 0.13.0 和新版面板。默认读取 Microsoft 365 和 Gmail 的 SMTP 欢迎响应。不登录、不发信。反向 DNS 和一般信誉需另行选择，结果不代表送达率。

- [`nodepulse-netdiag-v0.1.0`](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-netdiag-v0.1.0) 网络环境诊断。需 Agent 0.13.0 和新版面板。默认只读本机配置，BGP 和 UDP 映射可选。勾选时外部服务可见节点出口。

- [`nodepulse-regionspeed-v0.1.0`](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-regionspeed-v0.1.0) 分地区测速。需 Agent 0.13.0 和新版面板。每次单独确认上、下行合计 10–100 MiB 预算。国内测试点须在节点配置已获授权的服务。

- [`nodepulse-load-v0.2.1`](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-load-v0.2.1) 系统性能诊断。区分磁盘空闲与统计不可用，标注 PSI 缺失。可选 SSH 登录统计需另行安装采集器并使用 Agent 0.13.0，每次需用户授权。

- [`nodepulse-ipquality-v0.2.0`](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-ipquality-v0.2.0) IP 质量。增加 IPinfo 免费归属数据和四来源风险证据对照。实际查询时外部服务可见节点出口。缺失数据不代表低风险。

- [`nodepulse-media-v0.2.0`](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-media-v0.2.0) 流媒体与 AI 服务检测。新版面板区分公开页面、区域和可用性证据，并使用 Google 公共 DNS 比对所选域名。匿名检测无法证明账号可播放或登录。

- [`nodepulse-benchmark-v0.4.0`](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-benchmark-v0.4.0) 硬件测评。需 Agent 0.13.0 和新版面板。支持多核对比、内存深测、随机读写和网络单测。默认不运行网络测速，逐次确认预算，多线程负载需另行授权。

## 硬件测评

[硬件测评 0.4.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-benchmark-v0.4.0) 需要 Agent 0.13.0 或更高版本。可只测网络，也可与 CPU、内存和磁盘一起测。默认不联网。勾选网络后，节点向 Cloudflare 测速，上传和下载合计 10–500 MiB，协议开销另计。插件单独安装。升级时须确认新增的多线程权限。可选最多 4 线程、内存深测、4 KiB 随机读写。每次运行前请核对节点和预算。磁盘默认写入并读回 64 MiB，至少需要 128 MiB 可用空间。每次确认 60 秒内有效，两次测评至少间隔 10 分钟。

## 可选的 SSH 登录失败统计

本版的两个 `featherprobe-ssh-summary-*` 程序分别适用于 x86_64 和 aarch64。安装或升级 Agent 不会自动安装、启用采集器。使用此功能前，请在插件商店选择目标服务器，在「系统性能诊断」0.2.1 或「安全巡检」0.2.0 中点击「安装采集器」并验证。Agent 自动下载并校验[共享采集器](collectors/ssh-summary/README.md)。每次读取需通过 TOTP 或 Telegram 验证。普通检测无需采集器。

## 构建

Agent 使用 Rust 1.100.1、Zig 0.14.1 和 Rust 的两个 Linux musl 目标。运行以下命令构建 Agent 和独立采集器的静态二进制并显示 SHA-256。结果可与发布清单比对。

```sh
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
bash scripts/rebuild-musl.sh
```

插件分别在 `plugins/` 下的组件目录运行 `cargo build --release --locked`。回程插件使用的 IPv4 ASN 数据来自 [IPtoASN](https://iptoasn.com/) 的 [PDDL 1.0 数据集](https://opendatacommons.org/licenses/pddl/1-0/)，快照和转换脚本位于 `plugins/backtrace/data/`。

如果要运行 Agent 的 Linux 安装测试，请将当前 Load 插件 Release 的两份已核验二进制放入 `plugins/load/dist/`，再到 `agent/` 执行 `cargo test --locked`。安装器的本地模拟测试使用 Node.js，在仓库根目录运行 `node tests/install.mjs`。此分支不包含面板部署配置或签名私钥。
