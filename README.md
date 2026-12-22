# NodePulse · 服务器探针

NodePulse 用 Rust Agent 监控 VPS。Agent 主动通过 WSS 连接 Cloudflare，面板提供实时曲线、多会话终端、插件商店、报告分享、告警和审计。

[部署面板](#部署到-cloudflare) · [安装 Agent](#添加服务器) · [升级 Agent](#升级-agent) · [插件商店](docs/plugin-store.md) · [GitHub Releases](https://github.com/milo-dev-tools/nodepulse/releases)

`main` 包含完整项目源码。面板静态文件在 `server/public/`，部署时无需额外构建前端或下载 Agent。Linux x86_64 和 aarch64 程序通过 GitHub Releases 按版本分发。

- **Agent**：Rust 单二进制，无运行时依赖，目标内存 < 8 MB，
  旧版实测 3.0 MB（终端开启时 3.2 MB，不含插件进程）。只出站连接，不开入站端口，NAT 后可用；
  支持 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` 环境变量经 HTTP CONNECT 代理
  出站（`NO_PROXY` 绕过，详见 agent/README.md）。
- **服务端**：Cloudflare Worker + Durable Object（WebSocket Hibernation），
  免费计划即可跑；指标降采样存 DO SQLite，保留 7 天。
- **面板**：与定版原型一致——左侧导航、服务器总览、4 张统计卡、按分组
  展示的信息密集节点卡（健康分/彩条/sparkline），干净浅灰底+真毛玻璃，
  深色玻璃终端（xterm.js），图表用 uPlot（约 50KB，本地 vendored 无 CDN）：
  卡片 sparkline 与详情趋势图（CPU/内存左轴 %、网络右轴速率、tooltip），
  纵轴留 padding 不贴顶不压平、高清屏 DPR 渲染、resize 自适应。与 Worker 同源部署，无构建步骤。卡片带真实
  地区/IP/运营商（服务端从 Cloudflare `request.cf` + `CF-Connecting-IP`
  获取，Agent 无法伪造；国家 chip 带国旗 emoji，详情与分享卡同步）与
  实测延迟（Agent 每 30 秒 ping/pong 测 RTT，
  随 metrics 上报 `latency_ms`）；分享卡为 1200×630 社交比例 canvas
  重新排版（顶部品牌+在线状态 pill+时间、服务器名+国旗/地区/IP/运营商、
  右上适中健康分盒、三条指标带百分比与用量、CPU 趋势独立带标题区、
  底部下载/上传/负载/运行/延迟五项、页脚生成时间；隐藏开关整行替换为
  已隐藏，下载 PNG 与预览同 canvas），隐藏开关同时隐藏主机名/IP/地区/
  运营商。本地 dev 无 cf 数据时卡片优雅降级为架构/主机名/规格行。
- **终端**：服务端下发开启后 Agent 开 PTY shell，浏览器底部多标签直接敲命令；
  同一台或不同服务器可多开（每台最多 4 个、总共最多 16 个），切换服务器/
  收起面板/浏览器断开重连/Agent 连接掉线都不会中断会话，标签保留并显示
  「重连中…」，恢复后自动接回并回放最近输出、发送断线期间排队的输入，
  关闭标签才结束。默认关闭、逐台开启。终端 Dock/详情抽屉/弹窗打开时
  锁定背景滚动并隔离滚轮链，滚轮只滚终端 scrollback，不带动上层页面。
  默认彩色提示符形如 `🟢  root@Tokyo-01 : 🔵  /etc/nginx #`（用户@主机
  绿色、目录蓝色，用户启动脚本可覆盖）；vi/vim 底部状态行完整显示，
  打开 Dock/切换标签/缩放窗口时自动 fit 并同步 PTY 尺寸。

## 项目管理（可选）

项目维护者可独立部署[项目管理端](docs/project-console.md)，管理安装域名、定时广告、公告和面板 / Agent 版本。自建面板默认关闭接入，仅在配置管理端地址后获取内容。安装统计需另外开启，仅登记完整域名并去重。版本比较在面板本地完成，升级由管理员执行。


## 指标上报间隔（心跳）

Agent 0.4.0 起支持在线切换上报间隔。调整的是实时指标的刷新频率，连接保活和延迟测量周期保持不变。

| 位置 | 可选项 | 生效范围 |
| --- | --- | --- |
| 设置 → 面板偏好 → 默认上报间隔 | 沿用本机、2 秒、5 秒 | 仅作用于选择「跟随全局」的节点 |
| 添加服务器 → 指标上报间隔 | 跟随全局、2 秒、5 秒 | 生成安装命令时写入当前选定的秒数 |
| 服务器详情 → 设置 → 指标上报间隔 | 跟随全局、2 秒、5 秒 | 单台固定值优先，切回「跟随全局」可取消固定值 |

全局初始为「沿用本机」，已有节点继续使用自己的 `--interval` 或 `NODEPULSE_INTERVAL`，新安装默认 5 秒。在线切换不会改写 VPS 上的配置文件。若要恢复原有本地间隔，请将全局设为「沿用本机」并让该节点「跟随全局」。

保存后，在服务器详情查看 Agent 确认的实际秒数。离线节点重连时自动同步。旧版 Agent 可继续监控，在线切换需[升级至 0.4.0 或更高版本](#升级-agent)。

## 日志审计

在侧边栏「分享与管理 → 日志审计」查看最近 30 天的登录日志、操作日志和终端审计。列表按浏览器本地时间展示。点开记录可查看变更和关联码，用同一关联码检索相关事件。完整来源 IP 每次查看都需要新的动态码或 Telegram 授权，30 秒后自动隐藏。[审计范围和保留规则](docs/audit.md)

「登录设备」可查看有效会话、下线指定设备或其他全部设备、开启 Telegram 新设备和异地登录提醒。三类日志均支持按筛选导出脱敏 CSV。可选的 R2 加密归档保留完整来源 IP，首次启用前请先备份密钥。登录提醒和归档默认关闭。

## Cloudflare 用量

在「设置 → CF 用量」按 UTC 日对比本站和整个账号的 Workers 请求、Durable Objects 请求与时长、SQLite 读写和存储峰值。占比以免费版额度为参考，实际账单通过页面里的「官方账单」查看。自建面板需按[只读分析接入说明](docs/cloudflare-usage.md)配置账号、脚本、Hub 命名空间和只读密钥。

## 插件商店

[回程线路检测](plugins/backtrace/README.md) 从所选 VPS 逐跳探测到北京、上海、广州、成都三大运营商及成都教育网的 13 个固定目标。报告按目标汇总识别到的骨干线路，展开可查看逐跳 IP、AS 编号、延迟和超时情况。插件 0.2.0 需要 Agent 0.7.0 或更高版本。Linux 未允许插件运行组执行非特权 ping 时，已获本机插件管理授权的 Agent 可代测这 13 个固定目标。无需修改系统设置。若容器同时禁止 Agent 发送 ICMP，仍会显示「ICMP 受限」。

Agent 0.5.0 起支持 v1.1 通用执行器，可安装[系统负载快照](plugins/load/README.md)和[路由跟踪工具](plugins/trace/README.md)。后者从所选节点跟踪到预设 HTTPS 端点的 IPv4 或 IPv6 路径，用表格和折线图展示每一跳的地址与往返延迟。Media 的签名安装兼容 Agent 0.3.0 起的版本。

在商店或插件详情中搜索服务器，按分组和状态筛选。选中一台后，核对目标名称和 ID 再确认安装或更新。新安装默认停用，更新保留原启停状态。运行页左上角可返回原服务器列表或当前服务器的「插件」标签。

在服务器卡片或详情的「插件」标签中点击圆形插件图标，可查看版本和上报时间，启动、停用或卸载插件。选择「检测与报告」打开独立运行页。启动只开放按需检测，点「开始检测」才会读取负载或访问目标服务。Media 0.1.0 支持 10 个流媒体及 AI 服务的 IPv4 / IPv6 页面可达性检测和地区提示。插件权限与终端开关相互独立。

在「检测报告」旁点「分享」，可为当前结果生成[限时只读链接](docs/plugin-store.md#分享检测报告)。默认 24 小时有效，隐藏节点身份和逐跳地址。持链接者无需登录，可筛选、展开明细或打印报告。

在 `server/` 目录运行 `npm run preview:plugins` 可体验多插件布局和模拟节点。参阅[安装、授权与故障排查](docs/plugin-store.md)、[插件标准](docs/plugin-standard.md)、[通用签名上架](docs/plugin-standard.md#通用插件上架命令)和[Media 发布说明](plugins/media/README.md#签名发布)。

## 目录

```
nodepulse/
├── agent/          Rust Agent（src/main.rs，构建见 agent/README.md）
├── plugins/        Media、负载、路由跟踪与回程插件、签名发布工具、清单及测试
├── docs/           插件商店使用说明和插件标准
├── server/         Cloudflare Worker + Durable Object + 面板（public/）
├── install.sh      Agent 一键安装脚本（与 server/public/install.sh 保持同步）
├── scripts/        GitHub Releases 发布工具
├── tests/          全链路端到端测试（真 Agent + 本地服务端）
└── README.md
```

## 分组 / 告警中心 / 告警通知 / 两步验证

- **分组**：添加服务器时可选已有分组或输入新分组；详情抽屉可改分组；
  面板按分组分区展示，未分组单独一区。API：`GET /api/groups`，
  创建/PATCH 服务器带 `group` 字段。
- **告警中心**：左侧「告警」进入独立视图，每条告警一张消息卡片
  （离线/恢复/CPU/内存/磁盘超阈值，含服务器+分组、触发值与峰值/阈值、
  发生时间、持续时长、进行中/已恢复状态），可筛选进行中/全部，点击卡片
  查看服务器详情。事件持久化在 DO SQLite `alert_events`（迁移兼容旧数据，
  保留最近 200 条），无论通知渠道是否开启都会记录；恢复会关闭原事件并
  新增恢复消息卡。API：`GET /api/alerts?status=active|all&limit=200`，
  侧边栏/移动端徽标显示进行中数量，WS 实时推送 `alert_event`。
- **告警通知**（设置页配置，默认关闭）：Telegram Bot + 通用 Webhook
  （POST JSON）可分别开关，有测试通知按钮。触发：节点离线/恢复上线、
  CPU/内存/磁盘超过阈值（默认 85%，可配）；同节点同类型冷却默认 30 分钟
  （恢复通知除外）。离线用 DO alarm 判定，约 1 分钟宽限后发送，防短暂
  重连误报。Bot Token / Webhook URL 存 DO SQLite，API 只回显掩码。
- **两步验证 TOTP**（设置页，默认关闭）：开启时生成密钥+二维码
  （本地 JS 生成），用 Google Authenticator 等扫码后输入 6 位码确认；
  使用口令登录或关闭验证器时需同时输入一组新的动态码。
- **[Telegram 扫码登录和终端授权](docs/telegram-auth.md)** 在「设置 → Telegram」里复用通知机器人或配置独立 Bot，绑定个人账号后可在口令登录与扫码登录之间切换。开启终端必须验证 TOTP 或 Telegram。验证时可选 12 小时（默认）或 24 小时，授权仅限当前登录和目标节点。新建或重连终端不会延长授权，退出登录会撤销授权。

## 部署到 Cloudflare

首次部署需要自己的 Cloudflare 账号和管理口令。请为每个环境独立配置密钥。已有面板请先核对目标 Worker 名称、Durable Object 和绑定，保留原有密钥。从旧版面板升级后需重新登录，终端需通过 TOTP 或 Telegram 验证。请在更新前结束活动终端。

```bash
cd server
npm install
npx wrangler login
npx wrangler secret put ADMIN_PASSWORD   # 面板管理员口令，自己定
npx wrangler secret put SESSION_SECRET   # 会话签名密钥，建议 32+ 位随机串
npm run deploy                           # wrangler deploy
```

部署后拿到 `https://nodepulse.<你的子域>.workers.dev`（也可绑自己的域名）。
打开面板，用 `ADMIN_PASSWORD` 登录。

Agent 与插件通过 [GitHub Releases](https://github.com/milo-dev-tools/nodepulse/releases) 按版本独立发布。面板部署只需引用已验证的发布版本。维护者请先按[发布流程](docs/github-releases.md)上传并核对文件，再部署引用这些版本的面板。

默认环境使用 `npm run deploy -- --name <已部署的脚本名> --keep-vars` 保留控制台中的用量变量。使用命名环境时请选中对应环境。现有测试站用 `npm run deploy:test`，保留用量变量和 R2 归档绑定。

## 升级 Agent

[Agent 0.8.0](https://github.com/milo-dev-tools/nodepulse/releases/tag/nodepulse-agent-v0.8.0) 起，安装器和 Agent 直接从 GitHub Releases 拉取固定版本。监控、终端和插件管理仍通过原面板通信。发布新版本不会自动更改 VPS。

1. 先结束目标服务器上的终端会话和检测任务。升级会重启 Agent。
2. 用原脚本安装的 systemd 节点，打开「服务器详情 → 设置」，复制升级命令到该 VPS 执行。命令先校验 `install.sh` 的 SHA-256，再运行脚本。脚本固定两个 Linux 架构各自的 SHA-256，在校验通过前不会执行下载的程序。
3. 节点重连后核对 Agent 版本、上报间隔与插件清单。仅传 `--upgrade` 保留原连接配置、上报间隔与插件授权，不能同时传 `--interval`。失败时检查下载连通性、版本和摘要，勿跳过校验。

手动部署的节点可从同一版本标签获取 `nodepulse-agent-x86_64` 或 `nodepulse-agent-aarch64`。两者均为静态 musl 程序。请对照可信版本的 `install.sh` 中相应架构的 SHA-256 核验，确认无误后替换旧文件并按原配置重启。

如需同时更改插件安装权限，可在 `--upgrade` 后追加 `--allow-plugin-install` 授权或 `--disable-plugin-install` 撤销。旧标记 `.media-managed` 仍可单独授权 Media 的启停和卸载，彻底撤销请参阅[授权范围和撤销](docs/plugin-store.md#授权范围和撤销)。

## 添加服务器

1. 面板点「添加服务器」，填写名称。HTTPS 面板默认勾选「允许面板在此节点安装和管理签名插件」，可在生成命令前取消。勾选时命令包含 `--allow-plugin-install`。生成的命令包含只显示一次的 token，请勿分享。
2. 在 VPS 执行该命令。校验通过后，脚本按 `uname -m` 选择对应架构的 GitHub 发布包，安装 Agent、写入 `/etc/nodepulse/agent.env`（权限 600），并启动 systemd 服务。
   - 首次离线安装可将已核验的脚本和对应版本的程序复制到 VPS，设置 `NODEPULSE_BINARY=<本地程序路径>` 后运行该脚本。离线文件也必须匹配脚本内置摘要。`NODEPULSE_SHA256` 可用于附加校验，`NODEPULSE_DOWNLOAD_URL` 已停用。
   - 下载需能通过 HTTPS 访问 `github.com`、`release-assets.githubusercontent.com` 和 `objects.githubusercontent.com`。下载请求不携带面板令牌。旧 Agent 通过原路径访问已批准的插件文件时，由 Worker 兼容转发。
3. 回到面板，卡片变在线即成功。终端需在详情页逐台手动开启。

手动运行 Agent（不用 systemd 时）：

```bash
NODEPULSE_SERVER=https://panel.example.com NODEPULSE_SERVER_ID='<id>' \
NODEPULSE_TOKEN='<token>' NODEPULSE_INTERVAL=5 ./nodepulse-agent
# 也可通过参数运行
# ./nodepulse-agent --server https://panel.example.com --id '<id>' --token '<token>' --interval 5
```

## 本地开发

```bash
# 服务端 + 面板
cd server && npm install
cp .dev.vars.example .dev.vars   # 填本地 ADMIN_PASSWORD / SESSION_SECRET
npm run dev                      # http://127.0.0.1:8787

# Agent（另开终端；需要 Rust 工具链）
cd agent && cargo build --release
NODEPULSE_SERVER=http://127.0.0.1:8787 NODEPULSE_SERVER_ID=<id> \
NODEPULSE_TOKEN=<token> ./target/release/nodepulse-agent
```

## 测试

在仓库根目录执行。发布校验、Agent 单元测试和插件端到端测试需要先[恢复发布文件](docs/github-releases.md#恢复测试文件)。开发环境使用 Python 3.10+、Node.js 22.13+ 和 curl。

```bash
npm ci --prefix server
npm --prefix server run test:releases
python3 -m venv .venv
py=.venv/bin/python
"$py" -m pip install -r docs/plugin-v1.1/requirements.txt
# 校验 Media 双架构发布文件、摘要和签名
# 按 docs/plugin-standard.md 第 1 节准备 Python 开发环境后校验通用签名包
npm --prefix server run test:catalog
npm --prefix server run test:plugins

# 1) 自动启动隔离的本地 Worker
(cd server && EXPECT_NET=1 npm run test:e2e)
(cd server && npm run test:features)
(cd server && npm run test:telegram)
(cd server && npm run test:interval)
(cd server && npm run test:usage)
(cd server && npm run test:audit)

# 2) Agent 自测（本地 WS 测试服务端，含终端 echo / resize / 重连 / CONNECT 代理）
python3 agent/tests/test_agent.py      # Linux x86_64，其他架构请指定匹配的测试程序路径

# 3) 全链路（真实 Agent + 本地服务端，含 RSS 实测）
node tests/e2e-full.mjs         # 在 Linux 上使用隔离的本地 Worker
```

完整发布流程、源码标签和校验方法见[发布维护文档](docs/github-releases.md)。

## 安全说明

- **终端 = 远程执行权限**。能登录面板并开启终端的人，就能在该服务器上以
  Agent 运行用户（默认 root）执行任意命令。请用强口令，不要把面板暴露给
  不信任的人；终端默认关闭，只对需要的服务器开启。
- 每台服务器一个 token，服务端只存 SHA-256 hash，明文仅创建时返回一次；
  token 泄露后在面板删除该服务器并重建。Agent 配置文件权限 600。
- Agent 只出站连接服务端，不监听任何端口；连接走 WSS/TLS。
- 当前版本支持单管理员、验证器和 Telegram。多人权限分级、Passkey 和终端端到端
  加密为后续版本事项。

## 架构与协议

```
安装脚本和 Agent ──HTTPS 下载──▶ GitHub Releases（固定版本）
VPS Agent ──出站 WSS──▶ Worker + Durable Object(Hub) ──WSS──▶ 浏览器面板
                              │ DO SQLite（servers / metrics 降采样）
                              └── 静态面板 public/ 同源托管
```

- Agent 连 `GET /ws/agent`（`Authorization: Bearer <token>` + `X-Server-Id`），
  先发 `hello`（主机名/OS/内核/CPU），之后按[当前上报间隔](#指标上报间隔心跳)发送 `metrics` JSON
  （CPU%、内存、磁盘、上下行速率与累计、负载、运行时间、TCP 连接、进程数、
  `latency_ms`）。连接时 Worker 从 `request.cf` 取 country/city/region/
  colo/asn/asOrganization 与 `CF-Connecting-IP` 存入服务器记录 `net`
  （snapshot/API/上下线推送均带），客户端自带同名头会被剥离防伪造。
  延迟与保活：Agent 每 20 秒发 WS 协议 Ping（CF 运行时自动回 Pong、
  不唤醒 DO）；连接后约 0.3 秒首 ping、之后每 30 秒发精确字符串
  `{"type":"ping"}`，服务端 `setWebSocketAutoResponse` 自动回
  `{"type":"pong"}`（不唤醒 DO），Agent 算 RTT 随 metrics 上报；旧 Agent
  无此字段时面板显示 —。60 秒无任何入站判定半开连接并主动重连，
  终端会话保留。浏览器面板同样每 25 秒发精确 ping、65 秒无入站自动
  重连；Agent 掉线期间终端标签显示「重连中…」、输入排队，恢复后自动
  reattach 回放并发送排队输入。
- 浏览器连 `/ws/browser`（会话 cookie），收 `snapshot`（含存活终端会话
  注册表 `term_sessions`）后实时收 `metrics` / 上下线推送。
- 终端多会话协议：控制走 JSON（`term_open/attach/resize/close`，均带
  `session_id` + `server_id`）；输入输出走二进制帧
  `[version=1][flags][sid_len][session_id][payload]`，flags bit0 为回放帧
  （payload 前缀 `[attach_id_len][attach_id]`，DO 据此只投递给请求回放的
  浏览器并剥离前缀）。会话注册表存 DO SQLite `term_sessions`，浏览器订阅
  关系存 socket attachment，休眠唤醒后路由不变。Agent 每会话保留最近
  64KB 输出环形缓冲，`term_attach` 时回放；会话在 Agent 侧存活，浏览器
  断开、Agent WS 重连都不杀 shell（hello 带 `term_sessions` 与 DO 对账），
  手动关闭标签、shell 退出或 10 分钟无输入/输出才结束。限额：每台 4 个、
  总共 16 个，服务端与 Agent 双重校验，超限返回中文错误提示。
- DO 使用 WebSocket Hibernation API，空闲连接休眠不计 duration。
  无论选 2 秒或 5 秒，历史指标按服务端接收时间每台每 30 秒最多写入一条，保留 7 天。
  上报时实时更新内存中的最后接收时间，随历史记录写入 `last_seen`，断线时补写。Hub 在写入历史时每小时最多清理一次过期记录。

## 服务器详情分组标签

详情抽屉有五个标签。**概览**（指标格 +
uPlot 24 小时趋势 + 双列系统信息 + 分享/打开终端入口）、**插件**（管理和运行插件）、**终端**
（权限开关、新建终端、本机终端会话列表可打开/关闭，标签带运行中
计数徽标）、**告警**（该服务器告警消息卡片，复用告警中心数据按
server 过滤，标签带进行中计数徽标）、**设置**（改名、分组、指标上报间隔、终端
权限、分享卡、删除危险区）。默认打开概览；告警中心点卡直达告警
标签。切换标签不销毁终端会话与图表实例（回概览重绘尺寸），Esc
关闭与背景滚动锁定不变；移动端抽屉近全宽、标签横滑。
