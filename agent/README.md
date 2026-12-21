# NodePulse Agent

装在 VPS 上的探针：只出站连接 NodePulse 服务端（Cloudflare），上报健康指标，
并提供服务端下发的 PTY 命令终端。Rust 单二进制，无 async 运行时，
实测 RSS 约 3.1 MB（目标 < 8 MB；经 HTTP 代理连接时约 3.9 MB）。

## 构建

需要 Rust stable（edition 2021）。内存紧张的机器请限制并行度：

```sh
CARGO_BUILD_JOBS=1 cargo build --release
cp target/release/nodepulse-agent ./nodepulse-agent
```

release profile 已配置 `opt-level="s"`、`lto=true`、`codegen-units=1`、
`panic="abort"`、`strip=true`。发布版为静态 musl 二进制（x86_64 约 1.7 MB、
aarch64 约 1.5 MB，`file` 显示 statically linked），不依赖系统 glibc 版本，
老系统（CentOS 7 / Debian 11 等）可直接运行。交叉构建：
`cargo zigbuild --release --target x86_64-unknown-linux-musl`（aarch64 同理换 target）。

依赖：tungstenite（rustls + webpki-roots，ring 加密后端）、rustls、
serde / serde_json、libc。

## 运行

```sh
./nodepulse-agent --server wss://panel.example.com --id <server_id> --token <token> [--interval 5]
```

| 参数 | 环境变量 | 说明 |
| --- | --- | --- |
| `--server` | `NODEPULSE_SERVER` | 面板 origin，不带路径；接受 `ws://`、`wss://`、`http://`（→ws）、`https://`（→wss），末尾斜杠自动去掉，Agent 自行拼 `/ws/agent` |
| `--id` | `NODEPULSE_ID` 或别名 `NODEPULSE_SERVER_ID` | 服务器 ID，作为 `X-Server-Id` 请求头 |
| `--token` | `NODEPULSE_TOKEN` | 作为 `Authorization: Bearer <token>` 请求头；不会打印到日志 |
| `--interval` | `NODEPULSE_INTERVAL` | 指标上报间隔秒数，默认 5 |

命令行参数优先于环境变量。`--help` 输出用法。日志打到 stderr，带 UTC 时间戳。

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

- 连接成功后先发 `hello`（hostname / OS / 内核 / CPU 型号与核数 / arch / 版本），
  随后立即发第一帧 `metrics`，之后每 interval 秒一帧。
- 指标真实采集：CPU 使用率（`/proc/stat` 差分）、内存与 swap（`/proc/meminfo`，
  used = total − available）、磁盘（`statvfs("/")`）、网络（`/proc/net/dev`
  非 lo 接口汇总，`net_rx_bps`/`net_tx_bps` 为 bytes/s）、负载（`/proc/loadavg`）、
  uptime（`/proc/uptime`）、`tcp_conn` 为 `/proc/net/tcp{,6}` 中 ESTABLISHED
  （状态 `01`）连接数、`process_count` 为 `/proc` 下数字目录数。
- 终端多会话：服务端发 `term_open{session_id,cols,rows}` 开 PTY（shell 取
  `$SHELL`，否则 `/bin/bash`、`/bin/sh`；`TERM=xterm-256color`）。已知
  shell 以真实名称交互启动（Bash 不以 `sh` 名义启动）；子进程环境在 fork
  前构造并以 `execve` 传入，排除 `NODEPULSE_*` 服务凭据。默认彩色提示符
  `🟢  用户@主机 : 🔵  当前目录 #/$`：Bash 的 ANSI 用 `\[ \]` 包裹，
  系统 bashrc 覆盖继承 PS1 时经 memfd rcfile wrapper 区分系统默认与用户
  `~/.bashrc` 自定义（自定义优先）；`/bin/sh` 用 POSIX `${PWD}` 展开。
  最多同时
  4 个会话（超限回 `term_error`）。输入输出走二进制帧
  `[version=1][flags][sid_len][session_id][payload]` 按会话路由；
  `term_resize{session_id}` 用 `TIOCSWINSZ` 调整窗口，`term_close{session_id}`
  杀该会话进程组，`term_close_all` 关全部。每会话保留最近 64KB 输出，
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
  `NODEPULSE_WS_PING_SECS` / `NODEPULSE_DEAD_AFTER_SECS`。

## 测试

```sh
python3 tests/test_agent.py            # 默认测 ./nodepulse-agent
python3 tests/test_agent.py <binary>   # 或指定二进制路径
```

纯 Python 标准库手写 WS 服务端，验证握手头、hello、metrics 数值、
协议 Ping 帧与文本 ping/pong、latency_ms、半开死连接看门狗自动重连、
多终端路由隔离与限额、回放 attach、resize、term_close、
shell 退出通知、断线重连后会话存活与回放、带认证的 HTTP CONNECT 代理
穿越（校验 CONNECT 目标与 Proxy-Authorization、日志无代理凭据），并打印
3 终端时 VmRSS。最近一次输出见 `TEST-OUTPUT.txt`。
