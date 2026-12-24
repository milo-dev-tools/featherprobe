# 路由跟踪工具

`featherprobe-trace` 从所选服务器出发，逐跳显示通往一个预设 HTTPS 端点的 IP 地址、往返延迟和响应状态。支持 IPv4 和 IPv6。每次只测一条路径，检测结束后退出。

在[插件商店](../../docs/plugin-store.md)为节点安装「路由跟踪工具」。进入服务器页面，点插件图标，启动插件并确认网络权限。打开「检测与报告」，选好目标和协议，点击「开始检测」。表格按跳数排序，折线图在没有延迟数据的位置断开。

需要 Linux x86_64 或 ARM64、Agent 0.5.0 及以上和 `plugin_generic_v1` 能力。建议节点使用 Linux 5.11 及以上，以满足[执行器的系统调用要求](../../docs/plugin-store.md#运行边界)。在仓库根目录运行 `npm --prefix server run preview:plugins` 可查看法兰克福 DE-01 的模拟报告。演示不会访问目标服务。

## 探测方式与隐私

参考 [NextTrace 的 TCP 路由跟踪模式](https://github.com/nxtrace/NTrace-core/blob/main/README_zh_CN.md)，用 Rust 独立实现。程序逐次增加 IPv4 TTL 或 IPv6 Hop Limit，每跳创建一个非阻塞 TCP 套接字，只尝试连接一次目标的 443 端口。Linux 5.8 起可通过[连接阶段的内核错误队列](https://github.com/torvalds/linux/commit/45af29ca761c)读取 ICMP 或 ICMPv6 超时报文的来源地址。运行时无须安装 NextTrace、授予原始套接字权限或启动其他进程。

插件声明 `network.https`，只测到以下公共 DNS 服务的 HTTPS 端口。目标可见节点出口 IP。插件不发送 DNS 查询、TLS 或 HTTP 内容，不查反向 DNS、ASN 或地理位置，也不向第三方提交路径。面板收到的报告可能含有内网 IP，导出时请注意保密。

| 目标 ID | IPv4 | IPv6 |
|---|---|---|
| [`cloudflare`](https://developers.cloudflare.com/1.1.1.1/infrastructure/network-operators/) | `1.1.1.1` | `2606:4700:4700::1111` |
| [`google`](https://developers.google.com/speed/public-dns/docs/using) | `8.8.8.8` | `2001:4860:4860::8888` |
| [`alidns`](https://help.aliyun.com/en/dns/httpdns-ios14-native-encryption-dns-scheme) | `223.5.5.5` | `2400:3200::1` |

## 参数与预算

| 面板参数 | 命令行 | 范围 | 默认值 |
|---|---|---|---|
| 目标 | `--target` | 上表三个 ID 之一 | `cloudflare` |
| 网络协议 | `--ip` | `4` 或 `6` | `4` |
| 最大跳数 | `--max-hops` | 1–32 | 24 |
| 每跳超时 | `--timeout-ms` | 100–1000 毫秒 | 800 |

按 [v1.1 标准](../../docs/plugin-standard.md)仅接受预设 ID，不能传入任意主机、IP 或端口。检测串行执行，最多等待 32 × 1000 毫秒。Agent 总超时为 36 秒，地址空间上限 16 MiB，标准输出和错误输出分别限制为 8192 和 1024 字节。同一配置缓存 60 秒，两次实际启动至少间隔 60 秒。

在 Linux 节点上可直接运行已启用的程序。以下示例会从该节点探测 Google 的 IPv6 端点。

```sh
/usr/local/libexec/featherprobe/featherprobe-trace --json --target google --ip 6 --max-hops 20 --timeout-ms 600
```

## 如何读报告

[示例报告](report.example.json)中，第 3 跳超时，第 4 跳再次收到回应，第 5 跳连接成功。部分路由器会过滤或限速 ICMP。单跳超时不能证明在该处丢包。路径也可能随负载均衡变化。

每行以整数 `hop` 为唯一键，从 1 开始。`destination` 是本次选定的目标 IP，`address` 是响应 IP，`rtt_ms` 是本次探测的往返耗时，精确到 0.01 毫秒。无法确定响应地址时，地址和耗时均为 `null`。

| `status` | 含义 | 后续处理 |
|---|---|---|
| `hop` | 中间路由器报告 TTL 或 Hop Limit 耗尽 | 继续 |
| `timeout` | 规定时间内没有回复 | 继续 |
| `unknown` | 旧内核未提供跳点信息或错误类型无法确认 | 继续 |
| `reached` | 目标 TCP 端口握手成功，未验证 TLS、DNS 或 HTTP 服务 | 停止 |
| `refused` | TCP 连接被拒绝，无法确认拒绝方地址 | 停止 |
| `unreachable` | 没有可用路由或收到目的不可达响应 | 停止 |
| `unavailable` | 平台、套接字选项或本地权限不支持探测 | 停止 |

达到最大跳数也会停止。若报告中没有 `reached`，本次检测未确认到达目标。网络异常仍会输出报告并退出 0。参数错误退出 2，标准输出为空。

## 开发与验证

在本目录执行。单元测试与命令行测试无需访问探测目标。非 Linux 开发机执行 `--json` 会返回一行 `unavailable`。首次拉取依赖后可以加 `--offline`。

```sh
cargo test --locked
cargo run --quiet --locked -- --version
cargo run --quiet --locked -- --help
```

在仓库根目录先[恢复测试文件](../../docs/github-releases.md#恢复测试文件)，再验证[草稿](plugin.draft.json)、[签名描述](plugin.json)、双架构发布包和静态目录。Python 环境沿用[插件标准第 1 节](../../docs/plugin-standard.md#11-本地试跑)。

```sh
"$py" docs/plugin-v1.1/check.py --draft plugins/trace/plugin.draft.json --report plugins/trace/report.example.json
"$py" docs/plugin-v1.1/check.py --release plugins/trace/plugin.json --key plugins/generic-release-key.hex --report plugins/trace/report.example.json
npm --prefix server run test:catalog
npm --prefix server run test:plugins
```

构建新版本时同步更新 Cargo 版本、锁文件、草稿和样本。安装两个 musl target 后，在本目录执行以下命令。已发布版本可按[离线校验说明](../../docs/plugin-standard.md#通用插件离线校验)复核。

```sh
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
mkdir -p dist
for arch in x86_64 aarch64; do
  target="$arch-unknown-linux-musl"
  cargo build --locked --release --target "$target" --target-dir target
  cp "target/$target/release/featherprobe-trace" "dist/featherprobe-trace-linux-$arch"
done
```
