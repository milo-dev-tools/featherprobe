<img src="server/public/mark.svg" alt="" width="80" height="80" align="right">

# FeatherProbe 羽毛探针

**轻量部署，随时掌握服务器状态。**

在 Linux VPS 上运行一个 Rust Agent，就能在浏览器里查看多台服务器的实时负载、网络与告警。Agent 主动通过 WSS 连接 Cloudflare 面板，无需开放入站端口，适用于 NAT 后的节点。

[部署面板](server/README.md#首次安装与现有站点) · [添加服务器](#添加服务器) · [旧版兼容](#旧版兼容) · [插件商店](#插件商店) · [GitHub Releases](https://github.com/milo-dev-tools/featherprobe/releases)

## 主要功能

- **轻量采集**　[Agent](agent/README.md) 是独立的 Rust 二进制文件，不需要额外的运行时。旧版实测 RSS 约 3.0 MB，开启终端时约 3.2 MB，不含插件进程。支持通过 HTTP CONNECT 代理出站。
- **实时监控**　仪表盘展示节点分布、流量和近期告警。点击侧栏「快速访问」打开服务器概览，查看健康分、系统信息和过去 24 小时的 CPU、内存与网络趋势。上报间隔可选 2 秒或 5 秒。
- **多标签终端**　逐台开启终端，使用验证器或 Telegram 授权。同一台服务器最多打开 4 个会话，整个面板最多 16 个。连接恢复后自动接回存活的会话并回放近期输出。
- **按需检测和分享**　在目标节点运行插件，生成限时只读的检测报告。也可导出 1200 × 630 的服务器状态卡，选择隐藏主机名、IP、地区和运营商。
- **Cloudflare 托管**　Worker 同源托管面板、API 和本地图表资源。Durable Object 使用 WebSocket Hibernation 管理连接，SQLite 保留 7 天的降采样指标。

## 旧版兼容

现有服务器可以沿用原面板地址、节点 ID 和令牌。仅更换面板品牌无需重装 Agent。

- **节点配置**　保留 `nodepulse-agent.service`、`/etc/nodepulse/agent.env` 和 `/usr/local/libexec/nodepulse/`。现有 `NODEPULSE_*` 设置继续有效。自 0.8.1 起，Agent 和安装器支持 [`FEATHERPROBE_*` 别名](agent/README.md#运行)。旧版请继续使用 `NODEPULSE_*`。
- **下载和更新**　插件 ID、版本标签和二进制文件名保留 `nodepulse-` 前缀。Agent 0.8.0 和同版安装脚本使用原仓库地址。若遇到额外的仓库重定向，它们会拒绝下载。请用更新后的面板重新复制安装命令，已有节点可先[升级 Agent](#升级-agent)，再安装或更新插件。
- **自建面板**　升级时沿用原 Worker 名、域名及 Durable Object 绑定。默认部署名和测试环境名见 [Wrangler 配置](server/wrangler.toml)。

## 项目管理（可选）

**[面板接入文档](docs/project-console.md)** · [插件目录接口](docs/project-console.md#插件目录接入) · [插件 JSON 示例](docs/project-plugins.example.json)

项目维护者可独立部署[项目管理端](docs/project-console.md)，管理安装域名、定时广告、公告和面板 / Agent 版本。自建面板默认关闭接入，仅在配置管理端地址后获取内容。安装统计需另外开启，仅登记完整域名并去重。版本比较在面板本地完成，升级由管理员执行。


## 指标上报间隔（心跳）

Agent 0.4.0 起支持在线切换上报间隔。调整的是实时指标的刷新频率，连接保活和延迟测量周期保持不变。

| 位置 | 可选项 | 生效范围 |
| --- | --- | --- |
| 设置 → 面板偏好 → 默认上报间隔 | 沿用本机、2 秒、5 秒 | 仅作用于选择「跟随全局」的节点 |
| 添加服务器 → 指标上报间隔 | 跟随全局、2 秒、5 秒 | 生成安装命令时写入当前选定的秒数 |
| 服务器详情 → 设置 → 指标上报间隔 | 跟随全局、2 秒、5 秒 | 单台固定值优先，切回「跟随全局」可取消固定值 |

全局初始为「沿用本机」，已有节点继续使用自己的 `--interval` 或环境变量（`FEATHERPROBE_INTERVAL`、`NODEPULSE_INTERVAL`），新安装默认 5 秒。在线切换不会改写 VPS 上的配置文件。若要恢复原有本地间隔，请将全局设为「沿用本机」并让该节点「跟随全局」。

保存后，在服务器详情查看 Agent 确认的实际秒数。离线节点重连时自动同步。旧版 Agent 可继续监控，在线切换需[升级至 0.4.0 或更高版本](#升级-agent)。

## 日志审计

在侧边栏「分享与管理 → 日志审计」查看最近 30 天的登录日志、操作日志和终端审计。列表按浏览器本地时间展示。点开记录可查看变更和关联码，用同一关联码检索相关事件。完整来源 IP 每次查看都需要新的动态码或 Telegram 授权，30 秒后自动隐藏。[审计范围和保留规则](docs/audit.md)

「登录设备」可查看有效会话、下线指定设备或其他全部设备、开启 Telegram 新设备和异地登录提醒。三类日志均支持按筛选导出脱敏 CSV。可选的 R2 加密归档保留完整来源 IP，首次启用前请先备份密钥。登录提醒和归档默认关闭。

## Cloudflare 用量

在「设置 → CF 用量」按 UTC 日对比本站和整个账号的 Workers 请求、Durable Objects 请求与时长、SQLite 读写和存储峰值。占比以免费版额度为参考，实际账单通过页面里的「官方账单」查看。自建面板需按[只读分析接入说明](docs/cloudflare-usage.md)配置账号、脚本、Hub 命名空间和只读密钥。

## 插件商店

在服务器页打开「检测与报告 → 通知与定时」，可按节点配置 [Telegram / Webhook 通知、定时检测与告警规则](docs/plugin-automation.md)。默认关闭，硬件测评保留逐次确认，SSH 统计保留独立授权。

**[投稿社区插件](https://github.com/milo-dev-tools/featherprobe-plugins/blob/main/CONTRIBUTING.md)** · [Rust 模板和生成工具](https://github.com/milo-dev-tools/featherprobe-plugins) · [维护者审核发布指南](docs/community-plugins.md)

开发者向社区仓库提交单个插件的源码 PR。检查通过后，维护者按提交审核，独立重建并签名，再从官方 GitHub Releases 同步到商店。社区插件详情可查看作者、审核源码、PR 和权限。面板配置项目目录后，符合 v1.1 的新社区插件可在刷新目录后安装，无需逐个部署 Worker。社区安装要求 Agent 0.8.1 或以上，并满足插件自身要求。

[回程线路检测](plugins/backtrace/README.md) 从所选 VPS 逐跳探测到北京、上海、广州、成都三大运营商及成都教育网的 13 个固定目标。报告按目标汇总识别到的骨干线路，展开可查看逐跳 IP、AS 编号、延迟和超时情况。插件 0.2.0 需要 Agent 0.7.0 或更高版本。Linux 未允许插件运行组执行非特权 ping 时，已获本机插件管理授权的 Agent 可代测这 13 个固定目标。无需修改系统设置。若容器同时禁止 Agent 发送 ICMP，仍会显示「ICMP 受限」。

[系统性能诊断 0.2.0](plugins/load/README.md) 适合在 VPS 卡顿时按需运行。报告结合 CPU 忙碌度、虚拟化抢占、内存、Swap、磁盘读写和资源等待情况，提示可能的瓶颈并给出排查建议。已有「系统负载快照」的节点可在商店直接更新，插件 ID 仍为 `nodepulse-load`。

默认采样 1 秒，列出可见进程中 CPU 和内存占用各前 10 名。进程短名称、PID 和占用量会随报告回传，登录后导出的 JSON 也包含这些数据。若只需系统指标，可在检测前将「进程采集」设为「仅系统指标」。公开分享会移除进程排行。

[硬件测评 0.2.0](plugins/benchmark/README.md) 要求 Agent 0.12.0 或更高版本，节点须通过 WSS 上报测评能力。在插件商店选定服务器安装，再到服务器页启用。每次运行前[单独确认](docs/plugin-standard.md#73-硬件测评逐次确认)节点、负载、写盘量和流量。可只测网络，也可与 CPU、内存和磁盘一起测。默认不联网。勾选网络后，节点向 Cloudflare 测速，上传和下载合计 10–500 MiB，协议开销另计。默认 CPU、内存各测 2 秒，磁盘写入并读回 64 MiB，至少需 128 MiB 可用空间。可取消勾选磁盘。相邻测评至少间隔 10 分钟，建议避开业务高峰。

**[SSH 登录失败统计](collectors/ssh-summary/README.md)默认关闭。** 支持商店安装的节点（Agent 0.11.0 起）可在插件商店的「系统性能诊断」或「安全巡检」0.2.0 中选择服务器，点击「安装采集器」，用 Telegram 或动态码确认。Agent 自动下载、校验并安装，无需登录 VPS。回到服务器页启用主插件后，点击「验证并统计」。每次读取都要单独确认，结果不进入普通报告、导出或分享。已发布的 0.9.0 和 0.10.0 可继续使用已配置的采集器。

系统性能诊断的普通检测和[路由跟踪工具](plugins/trace/README.md) 都需要 Agent 0.5.0 或更高版本。路由跟踪工具从所选节点跟踪到预设 HTTPS 端点的 IPv4 或 IPv6 路径，用表格和折线图展示每一跳的地址与往返延迟。Media 的签名安装兼容 Agent 0.3.0 起的版本。

在商店或插件详情中搜索服务器，按分组和状态筛选。选中一台后，核对目标名称和 ID 再确认安装或更新。新安装默认停用，更新保留原启停状态。运行页左上角可返回原服务器列表或当前服务器的「插件」标签。

在服务器卡片或详情的「插件」标签中点击圆形插件图标，可查看版本和上报时间，启动、停用或卸载插件。选择「检测与报告」打开独立运行页。启动只开放按需检测，点「开始检测」才会采集诊断数据或访问目标服务。Media 0.1.0 支持 10 个流媒体及 AI 服务的 IPv4 / IPv6 页面可达性检测和地区提示。插件权限与终端开关相互独立。

在「检测报告」旁点「分享」，可为当前结果生成[限时只读链接](docs/plugin-store.md#分享检测报告)。默认 24 小时有效，隐藏节点身份和逐跳地址。持链接者无需登录，可筛选、展开明细或打印报告。

在 `server/` 目录运行 `npm run preview:plugins` 可体验多插件布局和模拟节点。参阅[安装、授权与故障排查](docs/plugin-store.md)、[插件标准](docs/plugin-standard.md)、[通用签名上架](docs/plugin-standard.md#通用插件上架命令)和[Media 发布说明](plugins/media/README.md#签名发布)。

## 目录

```
featherprobe/
├── agent/          Rust Agent（src/main.rs，构建见 agent/README.md）
├── collectors/     节点管理员单独授权的按需采集器
├── plugins/        Media、系统性能诊断、路由跟踪与回程插件、签名发布工具、清单及测试
├── docs/           插件商店使用说明和插件标准
├── server/         Cloudflare Worker + Durable Object + 面板（public/）
├── install.sh      Agent 一键安装脚本（与 server/public/install.sh 保持同步）
├── scripts/        GitHub Releases 发布工具
├── tests/          全链路端到端测试（真 Agent + 本地服务端）
├── REPORT.md       MVP 实测报告（RSS、二进制大小、测试结果、限制）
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

## 部署到 Cloudflare（用户操作，约 5 分钟）

首次部署可用[安装向导](server/README.md#首次安装与现有站点)设置密码，并选择验证器、Telegram 或跳过安全模式。已有站点保留原口令。以下命令适用于直接预设口令的部署方式。请为每个环境独立配置密钥。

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

Agent 与插件通过 [GitHub Releases](https://github.com/milo-dev-tools/featherprobe/releases) 按版本独立发布。面板部署只需引用已验证的发布版本。维护者请先按[发布流程](docs/github-releases.md)上传并核对文件，再部署引用这些版本的面板。

默认环境使用 `npm run deploy -- --name <已部署的脚本名> --keep-vars` 保留控制台中的用量变量。使用命名环境时请选中对应环境。现有测试站用 `npm run deploy:test`，保留用量变量和 R2 归档绑定。

## 升级 Agent

[Agent 0.12.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-agent-v0.12.0) 和同版安装器直接从 `milo-dev-tools/featherprobe` 下载固定版本。监控、终端和插件管理仍通过原面板通信。管理员决定何时升级，发布新版本不会自动改动 VPS。

1. 先结束目标服务器上的终端会话和检测任务。升级会重启 Agent。
2. 用原脚本安装的 systemd 节点，打开「服务器详情 → 设置」，复制升级命令到该 VPS 执行。命令先校验 `install.sh` 的 SHA-256，再运行脚本。脚本固定两个 Linux 架构各自的 SHA-256，在校验通过前不会执行下载的程序。
3. 节点重连后核对 Agent 版本、上报间隔与插件清单。仅传 `--upgrade` 保留原连接配置、上报间隔与插件授权，不能同时传 `--interval`。失败时检查下载连通性、版本和摘要，勿跳过校验。

手动部署的节点可从同一版本标签获取 `nodepulse-agent-x86_64` 或 `nodepulse-agent-aarch64`。两者均为静态 musl 程序。请对照可信版本的 `install.sh` 中相应架构的 SHA-256 核验，确认无误后替换旧文件并按原配置重启。

如需同时更改插件安装权限，可在 `--upgrade` 后追加 `--allow-plugin-install` 授权或 `--disable-plugin-install` 撤销。旧标记 `.media-managed` 仍可单独授权 Media 的启停和卸载，彻底撤销请参阅[授权范围和撤销](docs/plugin-store.md#授权范围和撤销)。

## 添加服务器

1. 面板点「添加服务器」，填写名称。HTTPS 面板默认勾选「允许面板在此节点安装和管理签名插件」，可在生成命令前取消。勾选时命令包含 `--allow-plugin-install`。生成的命令包含只显示一次的 token，请勿分享。
2. 在 VPS 执行该命令。校验通过后，脚本按 `uname -m` 选择对应架构的 GitHub 发布包，安装 Agent、写入 `/etc/nodepulse/agent.env`（权限 600），并启动 `nodepulse-agent.service`。若目标路径空闲，安装器还会尝试创建命令别名 `/usr/local/bin/featherprobe-agent`。
   - 首次离线安装可将已核验的脚本和对应版本的程序复制到 VPS，设置 `FEATHERPROBE_BINARY=<本地程序路径>` 后运行该脚本。离线文件也必须匹配脚本内置摘要。`FEATHERPROBE_SHA256` 可用于附加校验。安装器拒绝自定义下载地址。
   - 下载需能通过 HTTPS 访问 `github.com`、`release-assets.githubusercontent.com` 和 `objects.githubusercontent.com`。下载请求不携带面板令牌。旧 Agent 通过原路径访问已批准的插件文件时，由 Worker 兼容转发。
3. 回到面板，卡片变在线即成功。终端需在详情页逐台手动开启。

手动运行 Agent 0.8.1 及以上版本时可使用新变量。下载的文件按下方示例命名为 `nodepulse-agent`。

```bash
FEATHERPROBE_SERVER=https://panel.example.com FEATHERPROBE_SERVER_ID='<id>' \
FEATHERPROBE_TOKEN='<token>' FEATHERPROBE_INTERVAL=5 ./nodepulse-agent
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
FEATHERPROBE_SERVER=http://127.0.0.1:8787 FEATHERPROBE_SERVER_ID='<id>' \
FEATHERPROBE_TOKEN='<token>' ./target/release/nodepulse-agent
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
npm --prefix server run test:permissions

# 1) 自动启动隔离的本地 Worker
(cd server && EXPECT_NET=1 npm run test:e2e)
(cd server && npm run test:features)
(cd server && npm run test:telegram)
(cd server && npm run test:interval)
(cd server && npm run test:usage)
(cd server && npm run test:audit)

# 2) Agent 自测（本地 WS 测试服务端，含终端 echo / resize / 重连 / CONNECT 代理）
python3 agent/tests/test_agent.py

# 3) 全链路（真实 Agent + 本地服务端，含 RSS 实测）
node tests/e2e-full.mjs         # 在 Linux 上使用隔离的本地 Worker
```

两个架构的校验和及安装器固定版本见[发布清单](server/src/release-lock.json)。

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
