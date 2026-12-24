# TCP 回程线路检测 0.1.0

从选定服务器向国内三网固定测试点发起 TCP 连接，按运营商和轮次查看经过的路由器与 AS。适合回答「这次从服务器回到广东电信，哪些中间跳有响应，能看到哪些网络」。结果仅代表本次到该测试点的回程。家庭宽带、其他地区和反方向的路径可能不同。

**本地开发版**。本分支 Agent 0.13.0 支持校验和代测流程，尚未内置正式版签名描述摘要。开启本机开关也无法让未经审核的版本运行。本阶段只用临时签名和隔离 Linux 网络联测，没有在实际 VPS 上启用代测。

## 查看报告

在仓库根目录使用 Node.js 22.13 或更新版本和已安装的 server 依赖运行本地预览。

```sh
npm --prefix server run preview:plugins -- --tcproute
```

打开 [本地模拟面板](http://127.0.0.1:8798/)，点选电信、联通或移动，再选择某一轮。默认示例中，北京电信第一轮出现 AS4134、AS4809，第二轮只看到 AS4809。表格保留未响应的第三跳，因此只能说两轮的可见 AS 序列不同。切到联通可看到第二轮终点拒绝连接。预览不发起探测，修改选项后可再次生成模拟报告。

| 参数 | 可选值 | 默认 |
| --- | --- | --- |
| `region` | `bj` 北京、`sh` 上海、`gd` 广东、`sc` 四川 | 北京 |
| `carriers` | `ct` 电信、`cu` 联通、`cm` 移动，按选择顺序检测 | 全部 |
| `ip` | `4`、`6`，每次仅使用指定地址族 | IPv4 |
| `rounds` | 1–3，每轮从第 1 跳开始 | 2 |
| `max_hops` | 1–25，每轮到终点即停 | 24 |
| `timeout_ms` | 100–800 毫秒 | 500 毫秒 |

同一节点装有两款回程插件时，可以切换到[原有的 IPv4 ICMP 检测](../backtrace/README.md)。此操作只打开另一款插件。两款插件的协议、授权、测试点和缓存各自独立，不能直接把两份报告的差异认定为线路变更。需要更大范围的建连延迟抽样时可使用[全国三网质量](../trinet/README.md)。

## 如何识别变化

历史对照按同一节点、地址族、测试点和实际终点 IP 单独比较。首次可用报告建立基准。只出现一次新路径会提示复测，两次一致的观测确认变更，随后同一条路径不再重复提醒。未响应的跳点不会单独触发提醒。未启用外部通知也能在私有报告中查看变化。

本地预览的北京联通示例中，历史基准为 AS3257 → AS4837。两轮都新增了 AS10099 和 AS9929，面板高亮新增段并展开联通。电信两轮有分歧，移动可见路径未变。在「其他线路」中可查看这些结果。

## 怎么看路径

- 从小到大读取跳数。每个延迟是到该跳的往返时间，不能把各跳相加。相邻的相同 AS 在概览中合并，逐跳记录完整保留。
- `hop` 表示中间路由器回复。`timeout` 表示本跳等到超时，`unknown` 表示未能确认响应详情。后续跳可能继续回复。单次缺失不能推断丢包比例。
- `reached` 表示 TCP 建连成功，`refused` 表示收到拒绝连接的反馈，两种结果单独统计。`unreachable` 表示不可达，可能来自本机或中间路由器。达到跳数上限也可能仍未确认终点。
- `dns_failed` 表示解析失败或未获得所选地址族的候选地址，`no_public_address` 表示候选地址未通过公网范围检查。`no_listener` 表示 Agent 无法接收相关的 ICMP 错误，不能记录完整 TCP 路径。`unavailable` 表示本轮无法继续，`deadline` 表示超过整次任务的采样时限。
- 网络标签来自[离线 ASN 规则](../backtrace/src/networks.rs)，只使用有响应的中间跳。终点不作为骨干线路证据。看到 AS4809 仅说明观测到 CN2，不能区分 GIA 和 GT。AS 登记地来自 [IPtoASN](https://iptoasn.com/)，不用于定位路由器、机房或实际过境国家。多路径转发、接口选址、回包限制和数据快照时间都会影响结果。

## 授权与限制

`featherprobe-tcproute` 独立声明 `network.tcp_route`。用户在面板启用插件后，节点还须允许本机管理、通过签名和描述摘要审核，并在本机显式授权 TCP 代测。策略默认关闭。未启用返回 `tcp_route_disabled`，未通过审核返回 `policy_denied`。详情见 [Agent 说明](../../agent/README.md)。无需调整 `ping_group_range`，不借用旧 ICMP 代测权限。

Agent 仅解析 [Zstatic 固定测试点](https://www.zstaticcdn.com/) 的绝对域名 `{region}-{carrier}-v{ip}.ip.zstaticcdn.com.`，每个目标只解析一次，过滤非公网地址，同一任务内锁定该目标的地址。端口固定为 TCP 80，不发送应用数据。无自定义地址、端口、载荷或命令入口。目标可见节点出口 IP，解析器可见测试域名。真实运行前须确认对方的使用范围。

Agent 按跳数限制 TCP 连接。Linux 的 [IP_RECVERR 文档](https://man7.org/linux/man-pages/man2/IP_RECVERR.2const.html) 说明 TCP 套接字通过操作结果或 SO_ERROR 返回错误。为取得中间跳地址，Agent 在本机接收 ICMP 或 ICMPv6 错误，核对其中引用的本次 TCP 连接。不会向测试点发送 ICMP Echo。路由器屏蔽错误响应时，TCP 也无法补出这些跳点。

插件以 UID/GID 65534 运行，禁止创建网络套接字。Agent 经标准输入单向传递观测数组，插件只做离线标注。Agent 对照原始观测验证返回值。对外报告以 `target`、`round`、`hop` 为行键，包含地址族、响应 IP、RTT、状态、ASN、登记地和线路标签。报告可能含内网地址，仅供登录后查看与下载。禁止公开分享和定时检测。可选择订阅[线路变更提醒](../../docs/plugin-automation.md#线路变更提醒)，仅在手动检测后发送变更数量。

最多同时检测 3 个目标。默认上限为 144 次 TCP 连接尝试，最高 225 次。总时限 75 秒，子进程地址空间 32 MiB，单向输入和报告各不超过 65536 字节。重测至少间隔 120 秒，相同选项可复用 300 秒内的结果。

## 离线数据与验证

IPv4 沿用 [0.2.0 的 IPv4 快照](../backtrace/README.md#离线数据与构建)。IPv6 来自 [IPtoASN 的 IPv6 表](https://iptoasn.com/data/ip2asn-v6.tsv.gz)，按 [PDDL 1.0](https://opendatacommons.org/licenses/pddl/1-0/) 使用。源文件 Last-Modified 为 2026-12-23 19:25:41 UTC，gzip 的 SHA-256 为 `b56314cd6bd088ab8312beff62f90a70a4de7b48cac62311b1a40e8503f22b22`。生成脚本核对摘要后合并相邻同归属区间，并显式保留缺口。只解压本次选择的地址族。

在仓库根目录执行下面的离线校验。CLI 测试从[模拟报告](report.example.json)还原输入，核对完整输出，不解析域名或发起网络探测。Linux 双架构编译需准备对应的 Rust musl 目标和链接器。

```sh
cargo test --locked --manifest-path plugins/tcproute/Cargo.toml
python3 -B docs/plugin-v1.1/check.py --draft plugins/tcproute/plugin.draft.json --report plugins/tcproute/report.example.json
npm --prefix server run test:tcproute
npm --prefix server run test:routes
cargo build --locked --release --manifest-path plugins/tcproute/Cargo.toml --target aarch64-unknown-linux-musl --target x86_64-unknown-linux-musl
```

需要复现 IPv6 快照时运行 `python3 -B plugins/tcproute/data/build.py /path/to/ip2asn-v6.tsv.gz`。独立运行 `--json` 不会主动探测。没有 Agent 输入时程序会退出，不会回退到自行联网。
