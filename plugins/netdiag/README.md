# 网络环境诊断 0.1.0

本地开发版，使用插件标准 v1.1，需配套面板和支持 `network.stun` 的 Agent 0.13.0 开发版。尚未上架。它回答三个问题。

| 检查项目 | 可以看到什么 | 使用边界 |
| --- | --- | --- |
| 本机 TCP 与队列（默认） | 新 TCP 连接的默认拥塞控制算法、已加载的可用算法、默认队列策略 | 只读当前网络命名空间的内核设置。不检查每条连接或每块网卡 |
| BGP 路径（可选） | 所查出口的起源 AS、路径中与之直接相邻的最多三个候选上游、各自的观测路径数 | 采集器看到的路由无法确认商业关系，也不能用来还原本机到某个用户的逐跳回程 |
| NAT 映射（可选） | UDP 应答中的地址或端口有无转换，以及两个测试点看到的映射是否一致 | 单点可以对照本机，但不能比较两点。无应答不等于被防火墙拦截 |

只想查看 BBR 是否为默认算法时，保持初始勾选即可。如果可用列表中有 `bbr`，默认值是 `cubic`，表示当前已加载 BBR，系统默认选择 cubic。插件不会切换算法、安装内核模块或改动队列。

## 本地试用

在仓库根目录运行。预览中的节点、检测数据和交互均为模拟，浏览器只需连接 [127.0.0.1:8811](http://127.0.0.1:8811/)。初始历史报告展示完整样例，左侧下次检测默认只选本机。

```sh
npm --prefix server run preview:netdiag
npm --prefix server run test:netdiag
cargo test --locked --manifest-path plugins/netdiag/Cargo.toml
cargo run --locked --manifest-path plugins/netdiag/Cargo.toml -- --json
```

最后一条只读取本机。非 Linux 返回 `unsupported`。也可以按[本地校验流程](../../docs/plugin-standard.md#11-本地试跑)准备 Python 环境，再校验[草稿](plugin.draft.json)和[默认报告](report.example.json)。

```sh
"$py" docs/plugin-v1.1/check.py --draft plugins/netdiag/plugin.draft.json --report plugins/netdiag/report.example.json
```

在获准对外查询的节点上，使用面板单独勾选 BGP 或 NAT，也可使用独立程序。参数 `--checks` 是逗号分隔且不重复的 `local`、`bgp`、`nat`，默认 `local`。`--ip` 可选 `4`、`6` 或默认的 `both`，只影响外部项目。例如 `featherprobe-netdiag --json --checks bgp --ip 4` 会执行 IPv4 出口和路由查询。程序不接受地址、端口、URL 或自定义服务。

## 数据从哪里来

### 本机 TCP 与队列

只读三个 procfs 文件，各自独立返回结果，区分缺少接口、拒绝访问、格式异常和不支持。容器内能看到的设置可能与宿主机不同。

| 报告字段 | 文件 |
| --- | --- |
| 默认拥塞控制 | `/proc/sys/net/ipv4/tcp_congestion_control` |
| 已加载的可用算法 | `/proc/sys/net/ipv4/tcp_available_congestion_control` |
| 默认队列 | `/proc/sys/net/core/default_qdisc` |

内核对默认值、已加载算法和设备队列的说明见 [TCP sysctl](https://docs.kernel.org/networking/ip-sysctl.html) 和 [网络核心 sysctl](https://docs.kernel.org/admin-guide/sysctl/net.html)。

### BGP 路径

每个地址族先通过 HTTPS 访问 [ipify](https://www.ipify.org/) 的 `api.ipify.org` 或 `api6.ipify.org` 获取出口 IP，再将该 IP 作为 `resource` 发送给 [RIPEstat Looking Glass](https://data.stat.ripe.net/docs/data-api/api-endpoints/looking-glass)。请求附 `sourceapp=FeatherProbe`。两家服务均可见出口信息。ipify 返回非公网地址或协议不符时，不继续查询该族路由。

仅统计覆盖该地址的最长匹配前缀。逐条读取采集器的 AS 路径，排除 AS 集合、联盟标记和含私有、文档或保留编号的路径，参考 [IANA AS 号登记表](https://www.iana.org/assignments/as-numbers/as-numbers.xhtml)。遇到起源重复前置，只计一次直接相邻的 AS。多个有效起源并存时，报告 `multiple_origins`，不按多数票猜起源。明确标注的起源与路径相冲突时，报告数据异常。

每条有效路径最多为一个候选贡献一次。按样本数降序，同数按 AS 号升序。若仅观察到起源，保留起源和样本数，标记 `no_neighbor`。样本数包含没有相邻 AS 的路径和前三名以外的路径，因此前三名合计可以小于总数。样本数不表示流量、带宽或路由优先级。

每族最多两次 HTTPS 请求，禁用环境代理和重定向。ipify 响应上限 4 KiB，RIPEstat 解析上限 8 MiB、128 个采集器、8192 条对等观测。达到限制或请求超时时不采用截断结果。公开部署前应核对 [RIPEstat 使用说明](https://m.stat.ripe.net/docs/data-api/ripestat-data-api)，尤其是多节点的请求总量和登记要求。

### NAT 映射

每族从同一个 UDP 套接字分别向 [Cloudflare](https://developers.cloudflare.com/realtime/turn/faq/) 的 `stun.cloudflare.com:3478` 和 [Google](https://webrtc.org/getting-started/peer-connections) 的 `stun.l.google.com:19302` 各发送一次匿名 [STUN Binding](https://www.rfc-editor.org/rfc/rfc8489.html) 请求。服务可见该次的出口地址和端口。核对响应来源、交易 ID、地址族和报文结构，不接受第三方转发地址。

| 有效应答 | 报告怎么读 |
| --- | --- |
| 2 个且本地源相同、目标 IP 不同 | 对照本地端点和应答中的映射端点，再比较两个应答。地址或端口任一不同即判为有变化 |
| 2 个但条件不可比 | 转换与双点映射均保留未知 |
| 1 个 | 显示应答方及本次有无转换。双点映射未知 |
| 0 个 | 保留 DNS、无公网地址、无应答、连接失败、非法响应等原因之一。两项均未知 |

这里没有完成 [RFC 5780 的映射和过滤行为测试](https://www.rfc-editor.org/rfc/rfc5780.html#section-4.3)。不推断 NAT1–4、全锥型或对称型，也不能证明外部能主动连入。HTTPS 和 UDP 可能走不同出口，两组结果分别解释。

## 运行与隐私

- 仅手动运行。默认本机模式下 Agent 禁止创建网络套接字。显式选择外部项目后沿用普通网络沙箱，固定目标、公网地址筛选和协议由审核后的插件实施。不使用 ICMP、原始套接字、特权代测或第三方命令。
- 同一节点启动间隔至少 120 秒，同参数可复用 120 秒缓存。插件按选择顺序串行执行，双栈先 4 后 6。内部预算 50 秒，Agent 最长 60 秒，地址空间 32 MiB，标准输出 16 KiB。系统 DNS 阻塞仍可能触发 Agent 超时。
- 报告仅含受限设置值、状态和统计字段，不含出口地址、端口、原始路由记录或第三方错误正文。支持登录后查看和导出 JSON，禁止公开分享、定时检测和自动通知。AS 号仍可能透露网络归属，请谨慎转发导出文件。
- 详细约束见 [Agent 校验](../../agent/src/plugins/netdiag.rs)、[Hub 报告校验](../../server/src/netdiag.js)及[测试用例](../../server/tests/netdiag.mjs)。本地验证使用临时签名和模拟响应。真实服务可达性、实际 NAT 环境和原生 x86_64 Linux 运行仍需上线前复核。
