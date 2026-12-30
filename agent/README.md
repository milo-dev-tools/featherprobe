# FeatherProbe 羽毛探针 · Agent

Agent 在 Linux VPS 上运行，主动连接 Cloudflare 面板，上报健康指标并提供可选的 PTY 终端。它是一个独立的 Rust 二进制文件，无需异步运行时。旧版实测 RSS 约 3.1 MB，经 HTTP 代理连接时约 3.9 MB。

## 安装和升级

[Agent 0.17.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-agent-v0.17.0) 及其安装脚本通过 GitHub Releases 分发。面板生成的命令在 VPS 校验脚本 SHA-256，安装器按架构检查内置摘要，再替换程序和重启服务。首次部署见[接入第一台 VPS](../README.md#如何接入第一台-vps)。升级、离线安装及权限选项见[维护指南](../docs/operations.md)。版本与下载校验见[校验说明](../docs/github-releases.md)。

安装器将程序写入 `/usr/local/bin/featherprobe-agent`，通过 `featherprobe-agent.service` 加载 `/etc/featherprobe/agent.env`。测试节点请按[重新安装说明](../README.md#从测试版重新安装)操作。

## 卸载

仅移除面板记录会撤销连接凭据，VPS 上的服务和文件仍在。选择彻底卸载时，请先结束终端和检测任务。0.14.0 及更早版本需在独立 SSH 或 VPS 控制台执行面板生成的一次性命令。不要在将要停用的 Agent 自带终端中执行。

Agent 0.15.0 起支持远程卸载，默认关闭。若需启用，请在标准安装的 `/etc/featherprobe/agent.env` 中单独设置一行 `FEATHERPROBE_ALLOW_UNINSTALL=1` 并重启服务。撤销时改为 `0` 并重启。配置文件须由 root 持有且权限为 `0600`。只有采用标准 systemd 服务、以 root 运行、通过 WSS 接入并具备 Bash、curl、flock 和 systemd-run 的节点才会声明 `uninstall_v1`。终端授权和插件管理权限彼此独立，均不能开启远程卸载。

每次从面板发起彻底卸载均需二次验证。Agent 只接收任务 ID 和一次性凭据，通过独立的 systemd 临时服务运行构建时内置的[固定脚本](../server/public/uninstall-agent.sh)。脚本在操作前向配置中指定的 HTTPS 面板核实任务，随后清理标准安装及受管文件，并回报结果。若面板未收到成功回执，会保留节点记录。请从独立 SSH 核查本机状态。

## 插件

Agent 0.16.0 起支持[分地区测速 0.2.0](../plugins/regionspeed/README.md) 的社区下载。每次限一个社区地区，使用 IPv4，同一台 Agent 仍只运行一个任务。任务结束后可重新确认并立即测速，仍受每日配额限制。普通地点继续执行独立的 600 秒启动间隔。

为防止确认被重复使用，Agent 需要在 `/run/featherprobe-regionspeed-community` 创建并锁定 root 私有目录。每次启动社区测速时，Agent 会清理已满 60 秒的运行编号摘要，最多保留 64 条记录。重启 Agent 不会清除这些记录。

当前版本支持硬件测评 0.4.0、全国三网质量、TCP 回程线路检测、分地区测速、网络环境诊断和邮件可用性。插件单独安装，使用前请核对[版本要求](../docs/github-releases.md#当前版本)与[检测预算](../docs/plugin-checkup.md#预算和运行)。

0.10.0 增加硬件测评能力 `plugin_benchmark_v1`。0.9.0 及更早版本不支持此能力。仅通过 WSS 连接且服务用户为 root 时声明。Agent 每次重新校验签名、版本、描述摘要、启用状态、规范化参数、预算和有效期。面板的逐次确认有效 60 秒，请保持节点时钟同步。节点级冷却为 600 秒，进程内使用单调时钟，同时以 `/run/featherprobe-benchmark` 私有空目录的修改时间跨 Agent 重启限频。服务需要该目录的创建和修改权限。

Agent 0.12.0 兼容硬件测评 0.1.0，并支持[硬件测评 0.2.0](../plugins/benchmark/README.md) 单测网络或同时测 CPU、内存、磁盘和网络。0.1.0 原位更新到 0.2.0 须明确同意新增的 `network.bulk` 权限，面板在更新命令中附带 `approved_permissions: ["network.bulk"]`。仅此版本组合允许扩展权限。更新保留启停状态，默认仍只测 CPU、内存和磁盘。

测评子进程以 UID/GID 65534 单线程执行。0.1.0 和未选网络的 0.2.0 全程禁止联网。0.2.0 每次运行都要求确认字段 `network_bytes`，未选网络时必须为 0。选中网络时，Agent 核对该字段与 `network_mib` 换算后的字节数，范围为 10–500 MiB，默认 10 MiB。核对通过后才允许 DNS 和 HTTPS 所需的 TCP、UDP 套接字，仍禁止 ICMP、原始套接字和额外线程。签名插件只向 `speed.cloudflare.com` 测速，限制上传下载合计的有效数据量。实际计费流量还可能包含 DNS、协议开销和重传。

未选磁盘时不会创建磁盘测试文件。选择磁盘时，Agent 在 `/var/lib/featherprobe-benchmark` 下独占创建本次专用目录 `run`，要求文件系统可用空间至少为请求量的两倍。Agent 在启动子进程之前删除文件名和空目录，仅将已打开的文件交给子进程作为文件描述符 0，文件长度硬上限为确认的 16–256 MiB。启动和每次磁盘测评前检查残留，只清理已知位置的私有普通文件及空目录。遇到 `scratch_cleanup_failed` 请检查该路径的权限、链接或意外文件。清理失败时拒绝运行，不递归删除其他内容。

0.11.0 起支持通过插件商店按节点安装和卸载 [SSH 登录失败统计采集器](../collectors/ssh-summary/README.md)。Agent 沿用 WSS 和节点插件安装授权，只接受系统性能诊断 0.2.0 和安全巡检 0.2.0 对应的固定操作。用户通过 Telegram 或动态码确认后，Agent 按架构从固定 GitHub Release 下载，校验内置长度和 SHA-256，原子安装并上报新清单，无需重启。安装不会启用主插件或访问日志，每次统计需独立验证。沿用 0.9.0 起的本机配置时，本机摘要优先。

Agent 直接从 [GitHub Releases](https://github.com/milo-dev-tools/featherprobe/releases) 的 `<完整插件 ID>-v<版本>` 标签下载插件。下载请求不带面板地址、节点 ID 或令牌。请确保 VPS 能通过 HTTPS 访问 `github.com`、`release-assets.githubusercontent.com` 和 `objects.githubusercontent.com`。下载失败不会改用其他镜像或覆盖原插件。

Agent 0.7.0 为[回程线路检测 0.2.0](../plugins/backtrace/README.md)增加受限节点的 ICMP 代测。请先升级 Agent，再通过插件商店更新回程插件。已有 0.1.0 不会自动得到代测能力。

正常情况下，插件使用非特权 IPv4 ping。若 [Linux 的 `ping_group_range`](https://docs.kernel.org/networking/ip-sysctl.html) 未覆盖 GID 65534，例如值为 `1 0`，Agent 会核对本机插件管理授权、插件签名、启用状态和内置的发布摘要。仅全部匹配时，Agent 按面板选中的固定目标 ID 发送 ICMP Echo，在沙箱外采集跳点和耗时。代测时沙箱内禁止创建所有网络套接字，插件从单向管道读取数据并离线匹配 AS。其他插件不获得这项能力。

代测使用 Agent 自身已有的 [Linux 原始套接字权限](https://man7.org/linux/man-pages/man7/raw.7.html)，不会给插件添加 `CAP_NET_RAW`、修改系统配置或运行外部命令。若容器也禁止 Agent 发送 ICMP，报告会显示「ICMP 受限」。设置 `FEATHERPROBE_ICMP_BROKER=0` 后重启 Agent 可关闭本机代测。该设置不影响正常的非特权 ping。

Agent 0.5.0 新增 [v1.1 通用执行器](../docs/plugin-standard.md)，支持本机只读和经审核的 HTTPS 检测。负载快照与 Media 均独立下载。通用插件执行要求 Linux 支持 seccomp，地址空间受清单和 40 MiB 本机上限约束。

Agent 自 0.3.0 起支持从[插件商店](../docs/plugin-store.md)安装和更新签名的 Media。监控和终端可独立使用。0.4.0 静态构建文件大小约为 ARM64 1.82 MB、x86_64 2.15 MB。上方数据来自旧版测试。另在 ARM64 Linux 6.12 虚拟机中通过 WSS 连接 Cloudflare 测试站，每秒读取一次 /proc 中的 VmRSS。此次采样中，Agent 连接后约 1.9 MiB，安装时最高约 2.5 MiB。测试未启用终端，未启动 Media 检测子进程。

- **节点授权**　Agent 以 root 运行，通过 WSS 连接面板，并设置 `FEATHERPROBE_PLUGIN_INSTALL=1`。安装目录 `/usr/local/libexec/featherprobe` 及其上级路径须由 root 拥有，组和其他用户不可写，且不经过符号链接。安装脚本接受 `--allow-plugin-install` 和 `--disable-plugin-install`，Agent 本身通过环境变量读取授权。
- **安装和更新**　Agent 先用编译时内置的 Ed25519 公钥校验签名，再从固定的发布地址下载。校验大小和 SHA-256 后，在同一目录原子提交。新装默认停用，更新保留启停状态。构建时请保留仓库中的 `plugins/media/release-key.hex` 与 `plugins/generic-release-key.hex` 及其相对路径。构建 Agent 还需保留[回程目标表](../plugins/backtrace/src/targets.rs)。通用插件另检查描述签名和本机已安装记录，旧 Media 授权不会扩展到其他插件。Agent 仍可通过内置摘要识别旧版 Media 0.1.0。
- **撤销授权**　将 `FEATHERPROBE_PLUGIN_INSTALL` 设为 `0`。旧版授权标记 `/usr/local/libexec/featherprobe/.media-managed` 只允许启动、停用和卸载 Media。完全撤销管理权限还需删除旧标记。结束终端会话和检测任务后重启 Agent。已启用的兼容插件仍可按需运行，如需禁止检测请先停用插件。

## 构建

在完整仓库的 `agent/` 目录中使用 Rust stable（edition 2021）构建。编译时会嵌入 [卸载脚本](../server/public/uninstall-agent.sh)，请保留它的相对路径。内存紧张的机器可以限制并行度。

```sh
CARGO_BUILD_JOBS=1 cargo build --locked --release
cp target/release/featherprobe-agent ./featherprobe-agent
```

release profile 已配置 `opt-level="s"`、`lto=true`、`codegen-units=1`、
`panic="abort"`、`strip=true`。发布版为 x86_64 和 aarch64 静态 musl 二进制，不依赖系统 glibc 版本，
老系统（CentOS 7 / Debian 11 等）可直接运行。交叉构建：
`cargo zigbuild --release --target x86_64-unknown-linux-musl`（aarch64 同理换 target）。

依赖：tungstenite（rustls + webpki-roots，ring 加密后端）、rustls、
serde / serde_json、libc、nix、ring、ureq。

## 社区测速回归测试

在 Linux 上运行 `cargo test --locked -- plugins::regionspeed plugins::benchmark` 可验证描述、参数及确认预算。另在一次性离线 Linux 虚拟机中，确保 `/` 和空白的 `/run` 均由 root 持有且其他用户不可写，以 root 执行 `FEATHERPROBE_OFFLINE_TEST=community cargo test --locked community_replay_guard_in_offline_vm -- --ignored`。这项测试会在 `/run` 创建测试标记，验证互斥、立即重测、防重放和过期清理。

## 硬件测评回归测试

Linux 下的 `cargo test --locked benchmark` 覆盖两版清单、升级授权、确认有效期、磁盘和网络预算复算、剩余空间和 seccomp 限制。已有签名插件的测试依赖对应的构建产物，请先备好本架构的 `plugins/load/dist` 文件。

端到端测试 `signed_benchmark_in_offline_vm` 仅限一次性离线 Linux 虚拟机。以独立源码副本、临时签名密钥和单独的 `CARGO_TARGET_DIR` 构建测试程序，确保其中的通用插件公钥对应测试密钥。虚拟机内须有已启用的签名硬件测评插件及 `.v11` 安装记录、空白的 48 MiB 独立 `/var/lib` 文件系统和干净的 `/run`。两个目录都须归 root 所有且其他用户不可写，tmpfs 使用 `mode=0755`。以 root 运行 `FP_OFFLINE_BENCHMARK=1 cargo test --locked signed_benchmark_in_offline_vm -- --ignored --nocapture`，覆盖空间不足、残留清扫、符号链接拒绝、冷却、取消、超时、强杀、断线及一次完整测评。使用 0.2.0 时还会核验离线单测网络及组合测评，确保 DNS 失败时仍返回本机项目结果。此测试会重置虚拟机内的冷却目录。

验证签名升级时，在同一隔离环境的 `/upgrade/installed` 放置 0.1.0 二进制及对应的 `.v11` 记录。将签名的 0.2.0 版本描述、签名及当前架构的程序分别放到 `/upgrade/plugin.json`、`/upgrade/plugin.json.sig` 和 `/upgrade/binary`。运行 `FP_OFFLINE_BENCHMARK=1 cargo test --locked signed_benchmark_upgrade_in_offline_vm -- --ignored`，检查旧包验签、升级、启停状态保留及旧记录清理。

## 回程检测回归测试

在 Linux 上运行 `cargo test --locked` 可检查代测的签名摘要、版本、固定目标和参数预算，以及沙箱的套接字限制。以上测试无需向外部地址发包。

端到端测试 `signed_backtrace_in_offline_vm` 默认跳过。只在没有外网接口和默认路由的隔离虚拟机内运行。准备好已启用的签名插件及对应的 `.v11` 安装记录，将固定目标 `bj_ct` 映射到虚拟机内部的测试端点。以 root 运行，设置 `FEATHERPROBE_PLUGIN_INSTALL=1`，然后用 `NP_OFFLINE_ICMP_TEST=broker cargo test --locked signed_backtrace_in_offline_vm -- --ignored --nocapture` 验证。其他场景由下表指定，均需独立进程。

| 测试模式 | 隔离环境 | 预期 |
|---|---|---|
| `broker` | 组范围为 `1 0`，目标在回环接口 | 代测到达，取消后停止 |
| `two_hops` | 组范围为 `1 0`，目标与 Agent 间有一台虚拟路由器 | 首跳为路由器，第二跳到达 |
| `direct` | 组范围包含 65534 | 插件直接探测，Agent 不代测 |
| `denied` | 组范围为 `1 0`，另设 `FEATHERPROBE_PLUGIN_INSTALL=0` | ICMP 受限 |
| `optout` | 组范围为 `1 0`，另设 `FEATHERPROBE_ICMP_BROKER=0` | ICMP 受限 |
| `no_raw` | 组范围为 `1 0`，测试在自身线程模拟套接字限制 | ICMP 受限 |

## 运行

命令行参数优先于 `FEATHERPROBE_*` 环境变量。`FEATHERPROBE_ID` 优先于 `FEATHERPROBE_SERVER_ID`。

```sh
./featherprobe-agent --server wss://panel.example.com --id '<server_id>' --token '<token>' --interval 5
```

| 参数 | 环境变量 | 说明 |
| --- | --- | --- |
| `--server` | `FEATHERPROBE_SERVER` | 面板地址，不含路径。接受 `ws://`、`wss://`、`http://`、`https://`。Agent 使用对应的 WebSocket 协议连接 `/ws/agent` |
| `--id` | `FEATHERPROBE_ID` 或 `FEATHERPROBE_SERVER_ID` | 服务器 ID，作为 `X-Server-Id` 请求头 |
| `--token` | `FEATHERPROBE_TOKEN` | 作为 `Authorization: Bearer <token>` 请求头，不会打印到日志 |
| `--interval` | `FEATHERPROBE_INTERVAL` | 基础采样间隔，正整数秒，默认 5 |
| 仅环境变量 | `FEATHERPROBE_PLUGIN_INSTALL` | 设为 `1` 允许面板安装、更新、启动、停用和卸载签名插件，默认关闭 |
| 标准服务配置 | `FEATHERPROBE_ALLOW_UNINSTALL` | 设为 `1` 允许二次验证后的远程卸载，默认关闭 |
| 仅环境变量 | `FEATHERPROBE_ICMP_BROKER` | 设为 `0` 可关闭受限节点的 ICMP 代测 |
| 仅环境变量 | `FEATHERPROBE_SSH_SUMMARY_SHA256` | 兼容已有自管采集器。商店安装无需配置。显式设置会优先使用本机版本，摘要错误时拒绝读取 |

例如，`FEATHERPROBE_INTERVAL=2` 指定基础采样间隔为两秒。安装脚本另支持 `FEATHERPROBE_USER`、`FEATHERPROBE_BINARY` 和 `FEATHERPROBE_SHA256`。使用 `--allow-plugin-install` 或 `--disable-plugin-install` 设置插件管理权限。

`--help` 输出用法。日志打到 stderr，带 UTC 时间戳。

### 在线切换上报间隔

从 Agent 0.4.0 起，面板可以把指标上报间隔切换为 **2 秒** 或 **5 秒**，也可以恢复本地值。切换不重启 Agent，不中断终端，也不改变 WebSocket 保活和延迟探测的频率。下一次采样参考上次采样时间及新间隔。

每次连上面板，Agent 都先按本地值运行，在 `hello` 中通过 `report_interval_secs` 告知本地秒数，并在 `capabilities` 中声明 `report_interval_v1`。面板若有覆盖设置，需在每次重连时重新下发。旧面板不下发指令时，Agent 继续按本地值运行。

| 面板指令 | Agent 行为 |
| --- | --- |
| `{"type":"set_report_interval","seconds":2}` | 切换为 2 秒并立即回复 `{"type":"report_interval","seconds":2}` |
| `{"type":"set_report_interval","seconds":5}` | 切换为 5 秒并立即回复 `{"type":"report_interval","seconds":5}` |
| `{"type":"set_report_interval","seconds":null}` | 恢复本地值，回复中携带实际生效的秒数 |
| 缺少 `seconds` 或取值无效 | 忽略该指令，保持当前间隔 |

### 自适应上报

支持 `adaptive_metrics_v1` 的 Agent 在本次连接收到有效的 `{"type":"metric_demand","mode":"idle","threshold":85}` 后启用自适应上报。阈值范围为 50–99。收到无效指令保持现状，重连后重新协商。基础间隔的确认与临时切换互相独立。

| 模式 | 本地采样与发送 |
| --- | --- |
| `idle` | 最长每 5 秒采样，健康时每 30 秒上报一次。超过阈值的每帧和恢复首帧立即发送 |
| `overview` | 最长每 5 秒采样并上报 |
| `detail` | 最长每 2 秒采样并上报。运行终端或插件任务时本机也采用这一频率 |

若设置了更短的基础间隔，保留更快采样。模式或阈值切换后在下一次采样刷新。空闲时未发送指标的采样周期使用协议 Ping 保持链路活性。上报阈值与面板一致，CPU、内存或磁盘使用率严格大于阈值时触发。周期上报使用独立的单调时钟，异常帧不会推迟后续历史点。

## 代理

出站连接 honour 标准代理环境变量，走 HTTP CONNECT 隧道，隧道内再做
TLS+WebSocket（ws 明文目标同样走隧道）：

- wss/https 目标依次读 `HTTPS_PROXY`、`https_proxy`，ws/http 目标读
  `HTTP_PROXY`、`http_proxy`，都没有时回退 `ALL_PROXY`/`all_proxy`。
- 代理地址格式 `http://[user:pass@]host[:port]`（scheme 可省略，端口
  缺省 8080；user/pass 支持百分号编码，自动发 `Proxy-Authorization:
  Basic`）。只支持明文 HTTP 代理，`https://`/`socks5://` 代理会报错重连。
- `NO_PROXY`/`no_proxy` 命中则直连：逗号分隔，`*` 全绕过，条目可带
  前导点与 `:port`，域名条目同时匹配其子域名。
- 代理凭据只用于请求头，日志只打印代理 host:port，不打印凭据/token。
- 无代理环境变量时行为与之前完全一致（直连）。

## 行为

- 连接成功后先发 `hello`（hostname / OS / 内核 / CPU 型号与核数 / arch / 版本 / 能力 / 插件清单），
  随后立即发第一帧 `metrics`，之后按当前生效的间隔上报。ARM64 节点的 `/proc/cpuinfo`
  缺少 `model name` 时，优先展示架构与内核提供的 `CPU implementer` 和 `CPU part` 标识。
- 指标真实采集：CPU 使用率（`/proc/stat` 差分）、内存与 swap（`/proc/meminfo`，
  used = total − available）、磁盘（`statvfs("/")`）、网络（`/proc/net/dev`
  非 lo 接口汇总，`net_rx_bps`/`net_tx_bps` 为 bytes/s）、负载（`/proc/loadavg`）、
  uptime（`/proc/uptime`）、`tcp_conn` 为 `/proc/net/tcp{,6}` 中 ESTABLISHED
  （状态 `01`）连接数、`process_count` 为 `/proc` 下数字目录数。IPv4 和 IPv6
  连接表共用 8 KiB 缓冲区，逐块读取，每次上报均重新统计。
- Agent 0.17.0 起支持[选择单张网卡统计流量](../docs/operations.md#近-7-天流量)。读取成功时，
  每帧 `metrics` 附带 `net_interfaces`，每项为 `[网卡名, 累计接收字节, 累计发送字节]`。
  有 Docker 网桥、虚拟网卡或隧道时，同一次传输可能经过多个接口。对账时请按服务商的
  计费方式选择实际出口。选择网卡不改变原有的全机速率和累计收发字段。
- 网卡列表最多 32 项。名称仅支持 1 至 15 个 ASCII 字母、数字、下划线、点或连字符，
  排除 `lo`、`.` 和 `..`。列表放不下或遇到不支持的名称时会上报
  `net_interfaces_truncated: true`，汇总值仍包含所有非 `lo` 接口。读取失败时省略列表。
  Agent 每 30 秒最多检查一次 `/proc/net/route`。若可用 IPv4 默认路由中最低 metric
  只对应一张可选网卡，优先保留它并用 `net_default_interface` 提示。此提示不保证
  对应服务商计费网卡。网卡明细不包含 IP、网关或 MAC 地址。
- 健康分采样使用同一组 `/proc/stat` 计数差，`cpu_pct`、`iowait_pct`、`steal_pct`
  分别表示 CPU 使用率、I/O 等待和虚拟机 CPU 被抢占的时间百分比。没有有效差值、计数
  倒退或读取失败时省略这三项，已有 CPU 异常会等到下一次有效采样再判断是否恢复。
- `cpu_psi`、`mem_psi` 和 `io_psi` 对应 `/proc/pressure/{cpu,memory,io}` 中
  `some` 行的 `avg10` 百分比。每 10 秒刷新一次，缺失项不上报。若三项均不可用，
  5 分钟后再尝试，避免内核关闭 PSI 时持续读取不存在的文件。
- 终端多会话：服务端发 `term_open{session_id,cols,rows}` 开 PTY（shell 取
  `$SHELL`，否则 `/bin/bash`、`/bin/sh`；`TERM=xterm-256color`）。已知
  shell 以真实名称交互启动（Bash 不以 `sh` 名义启动）；子进程环境在 fork
  前构造并以 `execve` 传入，排除 `FEATHERPROBE_*` 服务凭据。默认彩色提示符
  `🟢  用户@主机 : 🔵  当前目录 #/$`：Bash 的 ANSI 用 `\[ \]` 包裹，
  系统 bashrc 覆盖继承 PS1 时经 memfd rcfile wrapper 区分系统默认与用户
  `~/.bashrc` 自定义（自定义优先）；`/bin/sh` 用 POSIX `${PWD}` 展开。
  最多同时
  4 个会话（超限回 `term_error`）。输入输出走二进制帧
  `[version=1][flags][sid_len][session_id][payload]` 按会话路由；
  `term_resize{session_id}` 用 `TIOCSWINSZ` 调整窗口，`term_close{session_id}`
  结束该会话进程组，`term_close_all` 关全部。每会话保留最近 64 KiB 输出，
  `term_attach{session_id,attach_id}` 时以回放帧（flags bit0，payload 前缀
  attach_id）发回并回 `term_attached`。会话存活于 Agent 进程：浏览器断开、
  Agent WS 断线重连都不杀 shell，重连 hello 带 `term_sessions` 列表对账，
  断线期间输出继续进回放缓冲。10 分钟无输入且无输出自动关闭并发
  `term_closed{session_id,reason:"idle_timeout"}`；shell 退出发
  `term_closed{session_id,reason:"exit"}`。
- 服务端 `{"type":"ping"}` 回 `{"type":"pong"}`；WS 协议层 Ping 回 Pong。
- 保活与延迟：每 20 秒发 WS 协议 Ping 帧（Cloudflare 运行时自动回 Pong，
  不唤醒休眠中的 DO）；连接后约 0.3 秒、之后每 30 秒发精确字符串
  `{"type":"ping"}`，服务端以 `setWebSocketAutoResponse` 自动回
  `{"type":"pong"}`（同样不唤醒 DO），Agent 据此算 RTT 随 metrics 上报
  `latency_ms`（首帧 metrics 无此字段；pong 超过 15 秒未回则停止上报旧值）。
  两条探针互为备份：中间设备吃掉协议 Ping 时文本 ping 仍能证明连接存活。
- 死连接检测：任意入站帧刷新看门狗，60 秒无任何入站判定半开连接，
  主动断开重连（不等 TCP 超时）；终端会话不随重连结束。TCP keepalive
  （idle 60s、间隔 15s、4 次）+ `TCP_USER_TIMEOUT` 120s 为兜底。断线后
  指数退避重连（1s→2s→…→60s 上限，加随机抖动），重连后重发 hello；
  连接存活超过 60 秒后退避重置。调参（测试用）：
  `FEATHERPROBE_WS_PING_SECS` 和 `FEATHERPROBE_DEAD_AFTER_SECS`，旧名 `FEATHERPROBE_WS_PING_SECS` 和 `FEATHERPROBE_DEAD_AFTER_SECS` 继续有效。

## 测试

```sh
cargo build --locked --release
python3 tests/test_agent.py ./target/release/featherprobe-agent
```

纯 Python 标准库手写 WS 服务端，验证握手头、hello、metrics 数值、在线切换 5 秒和 2 秒、恢复本地值、
协议 Ping 帧与文本 ping/pong、latency_ms、半开死连接看门狗自动重连、
多终端路由隔离与限额、回放 attach、resize、term_close、
shell 退出通知、断线重连后会话存活与回放、带认证的 HTTP CONNECT 代理
穿越（校验 CONNECT 目标与 Proxy-Authorization、日志无代理凭据），并打印
3 终端时 VmRSS。

### 终端背压和性能回归

每个 PTY 有独立的 64 KiB 待发队列，4 路共 256 KiB，按需分配。到达上限时暂停该路读取，
网络恢复可写后继续。每次轮转每路最多取 16 KiB。已进入传输层的帧、读取线程手上的数据和每路
64 KiB 回放另计。向 Shell 写入时，每路最多暂存 256 KiB 输入。剩余空间不足时整帧拒绝，
并在该终端提示。大文件建议通过文件传输工具发送。

主循环同时等待网络、终端事件与下一次定时任务。插件运行或下载期间仍按最多 100 毫秒间隔检查进度。
没有终端时不创建 PTY 线程。连接中断后按原规则保留会话，重连时只回放最近的内容。

在独立 Linux 测试机上运行，使用 Python 3.9+ 标准库。以下命令从 `agent/` 目录执行，
将 `AGENT` 指向待测构建。测试使用独立进程和本机回环连接。建议使用普通用户，避免在生产节点上
以 root 启动额外 Agent。TCP 用例需要独立网络环境和至少 10,064 个文件描述符的硬限制。

```sh
AGENT=./target/aarch64-unknown-linux-musl/release/featherprobe-agent
python3 tests/test_term_pressure.py "$AGENT"
python3 tests/perf_agent.py --agent "$AGENT" --case burst --mib 16 --pause 2 --check
python3 tests/perf_agent.py --agent "$AGENT" --case fair --interval 2 --check
python3 tests/perf_agent.py --agent "$AGENT" --case fair --interval 2 --mib 480 --rate-mib 8 --timeout 90 --check
python3 tests/perf_agent.py --agent "$AGENT" --case tcp --pairs 5000 --interval 2 --check
python3 tests/perf_agent.py --agent "$AGENT" --case idle --idle-ptys 4 --seconds 30 --check
sh tests/soak_24h.sh "$AGENT" > soak.json 2> soak.log
```

默认使用 WS。测 WSS 时给 `perf_agent.py` 传入 `--cert` 和 `--key`，并确保测试 Agent 信任
该证书、证书名称与回环地址相符。保持证书验证开启。实验室信任配置不得进入发布构建。

压力测试对带序号的二进制内容核对长度与 SHA-256。多终端用例向另外三路各发送 100 次回显请求。
每轮输出 JSON。用 `--pause 0` 比较正常吞吐。计算多轮 P95 时须分别统计各组的 `post_resume_s`，
它表示接收端恢复读取至收齐数据的时间。空闲测试只计 Agent 本身，插件和 Shell 子进程另计。

长测脚本固定每 5 秒上报，默认运行 24 小时，每 5 分钟在标准错误输出进度。最终 JSON 包含
每小时末 5 分钟的 RSS、匿名内存、线程和文件描述符中位数。末小时 RSS 比首小时增加超过
128 KiB、连续 6 个窗口上升或文件描述符和线程数增加等情况会返回非零退出码。
可先用 `FP_SOAK_SECONDS=30 sh tests/soak_24h.sh "$AGENT"` 验证环境。短测无法判断长期趋势。
