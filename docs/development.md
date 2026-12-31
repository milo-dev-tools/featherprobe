# 本地开发与测试

如果只想浏览界面，直接使用[模拟节点演示](../README.md#不装-agent能先试用吗)。以下步骤用于运行本地 Worker、接入测试节点和验证代码变更。

## 目录

| 路径 | 用途 |
| --- | --- |
| [server/](../server/) | Worker、Durable Object、浏览器面板和服务端测试 |
| [agent/](../agent/) | Rust Agent、终端、传输和插件执行器 |
| [plugins/](../plugins/) · [collectors/](../collectors/) | 插件源码、清单和需要单独授权的采集器 |
| [install.sh](../install.sh) | systemd 安装器，与 [面板副本](../server/public/install.sh) 保持同步 |
| [scripts/](../scripts/) · [tests/](../tests/) | Linux 双架构构建、恢复发布文件、安装和全链路测试 |

## 本地开发

在仓库根目录打开终端。使用 Node.js 22.19 或更高版本。首次启动前复制示例配置，已有 `.dev.vars` 时保留原文件。

```bash
cd server
npm ci
cp -n .dev.vars.example .dev.vars
```

为本地环境单独设置 `ADMIN_PASSWORD` 和 `SESSION_SECRET`，再执行 `npm run dev`。如需测试首次安装，请在空实例中按照[向导说明](../server/README.md#首次安装与现有站点)改用 `SETUP_TOKEN`。打开 [本地面板](http://127.0.0.1:8787/)，创建测试节点。

在同一台 Linux 测试机的仓库根目录另开一个终端，准备好 [Rust 工具链](../agent/README.md#构建)。以下回环地址只适用于 Agent 与 Worker 在同一台机器的情况。

```bash
cd agent
cargo build --locked --release
FEATHERPROBE_SERVER=http://127.0.0.1:8787 FEATHERPROBE_SERVER_ID='<节点 ID>' \
FEATHERPROBE_TOKEN='<节点令牌>' ./target/release/featherprobe-agent
```

跨机器接入请使用 HTTPS 面板。开发插件可先用 `npm run preview:plugins` 在 `server/` 目录启动[模拟商店](plugin-store.md#本地体验与接入范围)。社区投稿见[审核说明](community-plugins.md)和 [Rust 模板](https://github.com/milo-dev-tools/featherprobe-plugins)。

## 测试

从仓库根目录运行。准备 Python 3.10 或更高版本、Node.js、npm 和 curl。发布校验、Agent 测试和插件集成测试需要先[恢复发布文件](github-releases.md#恢复测试文件)。选择与改动相关的测试即可。

```bash
npm ci --prefix server
python3 scripts/restore-releases.py
npm --prefix server run test:releases
npm --prefix server run test:catalog
npm --prefix server run test:plugins
npm --prefix server run test:permissions
```

服务端测试使用本地环境。完整脚本列表见 [package.json](../server/package.json)。

```bash
(cd server && EXPECT_NET=1 npm run test:e2e)
npm --prefix server run test:setup
npm --prefix server run test:features
npm --prefix server run test:telegram
npm --prefix server run test:interval
npm --prefix server run test:usage
npm --prefix server run test:audit
```

测试服务器森林时，在 `server/` 目录运行以下命令。安装 Chrome 和 `playwright-core` 可同时验证上海、洛杉矶的四个换季时间点、树龄和公开开关。浏览器依赖缺失时请检查测试报告中的跳过项。

```bash
node --test tests/forest-birds.mjs tests/forest-growth.mjs tests/forest-ui.mjs tests/public-wall.mjs tests/wall-preferences-ui.mjs
```

在隔离的 Linux 测试机上，用当前源码构建 Agent，验证 WebSocket 握手、自适应上报、指标、终端、重连和内存占用。构建依赖仓库中的 `server/public/uninstall-agent.sh`。自适应上报与系统压力指标需要 Agent 0.15.0 或更高版本。

```bash
cargo build --locked --release --manifest-path agent/Cargo.toml
python3 agent/tests/test_agent.py agent/target/release/featherprobe-agent
FEATHERPROBE_TEST_AGENT="$PWD/agent/target/release/featherprobe-agent" node tests/e2e-full.mjs
```

## 架构与协议

```text
安装脚本与 Agent ── HTTPS ──► GitHub Releases
Linux Agent ── 出站 WSS ──► Worker + Hub ◄── WSS ── 浏览器面板
                                ├── Durable Object SQLite
                                └── 同源静态资源 public/
```

[Worker](../server/src/index.js) 将节点和浏览器连接路由到同一个 `Hub`。Hub 使用 WebSocket Hibernation，在休眠后从连接附加信息和 SQLite 恢复路由。

### 首次安装

首次向导在用户勾选同意[许可协议](../LICENSE)后，向同源 `POST /api/setup` 提交 `token`、`password`、`license_version`（字符串 `"1.0"`）和 `installation_stats`（布尔值，默认 `false`）。收到 `license_required` 时须重新确认协议。Hub 在本地保存接受时间、版本和参与选择。仅选择参与且设置成功时，响应才包含 `install_report`，由浏览器按[安装统计说明](project-console.md#安装数量与隐私边界)尝试发送一次。

### 连接和指标

- Agent 连接 `/ws/agent`，以 `Authorization: Bearer <token>` 和 `X-Server-Id` 鉴权。首条 `hello` 包含主机名、操作系统、内核、CPU 和存活终端。Worker 根据 `request.cf` 和 `CF-Connecting-IP` 记录网络位置、运营商和出口 IP。
- Agent 按[实际间隔](../server/README.md#指标上报间隔心跳)发送 `metrics`，包括 CPU、内存、磁盘、网络速率和累计量、负载、运行时间、TCP 连接数、进程数及 `latency_ms`。`iowait_pct` 和 `steal_pct` 来自 CPU 计数差，`cpu_psi`、`mem_psi`、`io_psi` 是 Linux PSI 的 `some avg10`。这五项都是 0 至 100 的百分比，无法采集时省略。
- Agent 0.17.0 起支持按网卡上报，`net_interfaces` 最多包含 32 组 `[网卡名,累计接收字节,累计发送字节]`。`net_default_interface` 是可选的 IPv4 默认路由提示。`net_interfaces_truncated` 表示列表不全。Hub 在历史采样时取选中网卡的计数，详情中的 `interfaces` 仅含名称。原有 `net_rx_total` 和 `net_tx_total` 仍统计全部非回环网卡。
- 登录后的节点快照和每次历史采样的 `metrics` 消息带有顶层 `traffic`。其中 `rx_bytes`、`tx_bytes`、`total_bytes` 为本期字节数，`observed_since`、`updated_at` 为毫秒时间戳，`start_date`、`next_date` 按节点结算时区计算，`partial` 标记不完整数据。字段缺省时沿用当前摘要，`null` 表示没有本期有效读数。保存统计设置时，Hub 推送 `traffic_updated`，仅正在查看对应节点详情的浏览器附带 `daily_traffic`。公开状态墙不提供流量明细。[流量周期](operations.md#本期流量)
- `POST /api/agent-release/check` 需登录，与 `GET /api/servers` 和浏览器快照共用 `agent_release`。检查完成时推送同名 WebSocket 消息。手动检查在 30 秒内复用结果。运行 `npm run test:releases` 验证发布流程，运行 `npm run test:usage` 验证流量统计。
- [服务器森林](user-guide.md#服务器森林)的管理员接口为 `GET /api/settings/wall` 和 `PUT /api/settings/wall`，请求更新时只传 `{"enabled":true}` 或 `{"enabled":false}`。变更产生 `wall.update` 审计记录和 `wall_updated` 通知。公开接口 `GET /api/public/wall` 在启用后返回所有节点，每个节点含累计稳定秒数 `stable_seconds` 和当前是否生长 `growing`。只检查开关时，用 `HEAD /api/public/wall`，开启时返回 200，关闭时返回 404，无响应正文。
- [健康分](operations.md#健康分怎么算)共用 `server/public/health.js`。登录后的节点快照包含 `health_history`。每次 30 秒历史采样后，`metrics` 消息可在顶层附带更新的 `health_history`，包含 `observed_ms`、`offline_ms`、`outages` 和 `jitter_ms`。其余帧复用上次摘要。公开状态墙只公开健康总分 `health_score`，不会发送健康分明细。在 `server/` 下运行 `npm run test:health`，安装 Chrome 和 `playwright-core` 后可同时运行浏览器测试。
- 浏览器带会话 Cookie 连接 `/ws/browser`。初始 `snapshot` 包含终端注册表，随后接收实时指标、上下线及告警事件。
- Hub 每次收到指标都会推送给在线面板并检查阈值。历史按服务端接收时间约每 30 秒采样一次。相邻两点合并更新 `last_seen` 和历史，待写点随 WebSocket 连接附件保留，每 10 分钟归档一组。断线时补写待写点和最近接收时间，历史保留 7 天，每小时最多清理一次。[存储格式和用量回放](cloudflare-usage.md#免费版用量回放)

### 保活与终端

Agent 每 20 秒发送 WebSocket Ping。自适应上报期间，空闲采样若省略指标消息也会发送协议 Ping。连接约 0.3 秒后发送首个文本 `{"type":"ping"}`，之后每 30 秒发送一次。Hub 使用 `setWebSocketAutoResponse` 自动回复 `{"type":"pong"}`，Agent 计算往返时间并随指标上报。Agent 连续 60 秒没有入站消息时主动重连。浏览器每 25 秒发送文本心跳，连续 65 秒未收到消息时重连。

[授权](telegram-auth.md#登录与终端)后，终端使用 JSON 控制消息 `term_open`、`term_attach`、`term_resize` 和 `term_close`。输入输出使用二进制帧。

```text
[version=1][flags][sid_len][session_id][payload]
```

`flags` 最低位表示回放。回放数据以 `[attach_id_len][attach_id]` 开头，Hub 据此找到请求回放的浏览器，去掉前缀后再转发。SQLite 的 `term_sessions` 保存会话注册表，连接附加信息保存浏览器订阅和待回放请求。

每台节点最多 4 个会话，整个面板最多 16 个。Agent 每个会话缓存最近 64 KiB 输出。浏览器断线或 Agent 重连时，存活的 shell 可重新接入。手动关闭终端、shell 退出或连续 10 分钟没有输入输出时，会话结束。

### 分组与告警

`GET /api/groups` 返回分组。创建和更新服务器时使用 `group` 字段。浏览器通过 `GET /api/alerts?status=active&limit=200` 查询进行中的事件，使用 `status=all` 读取全部状态。Hub 持久化最近 200 条 `alert_events`，通过 `alert_event` 实时推送。通知渠道、阈值与冷却规则见[日常监控与告警](operations.md#日常监控与告警)。
