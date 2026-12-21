# NodePulse · 服务器探针

漂亮、极轻的服务器管理探针：Rust Agent 装在 VPS 上（实测 RSS 约 3 MB），
只出站 WSS 连接 Cloudflare 服务端，上报健康指标；浏览器面板看实时卡片、
详情曲线、命令终端，并可生成 VPS 测试分享卡。

- **Agent**：Rust 单二进制（1.5 MB），无运行时依赖，目标内存 < 8 MB，
  实测 3.0 MB（终端开启时 3.2 MB）。只出站连接，不开入站端口，NAT 后可用；
  支持 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` 环境变量经 HTTP CONNECT 代理
  出站（`NO_PROXY` 绕过，详见 agent/README.md）。
- **服务端**：Cloudflare Worker + Durable Object（WebSocket Hibernation），
  免费计划即可跑；指标降采样存 DO SQLite，保留 7 天。
- **面板**：与定版原型一致——左侧导航、服务器总览、4 张统计卡、按分组
  展示的信息密集节点卡（健康分/彩条/sparkline），干净浅灰底+真毛玻璃，
  深色玻璃终端（xterm.js），图表用 uPlot（npm 依赖打包，无 CDN）：
  卡片 sparkline 与详情趋势图（CPU/内存左轴 %、网络右轴速率、tooltip），
  纵轴留 padding 不贴顶不压平、高清屏 DPR 渲染、resize 自适应。与 Worker 同源部署；前端源码在 `web/`（React 19 + HeroUI v3 + Tailwind CSS v4 + Vite + TypeScript），构建产物输出到 `server/public/`。卡片带真实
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

## 目录

```
nodepulse/
├── agent/          Rust Agent（src/main.rs，构建见 agent/README.md）
├── web/            面板源码（React + HeroUI，构建输出到 server/public/）
├── server/         Cloudflare Worker + Durable Object + 面板产物（public/）
├── install.sh      Agent 一键安装脚本（同步副本在 server/public/install.sh，
│                   面板同源托管，添加服务器时生成带参数的命令）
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
  登录需口令+验证码（±1 时间窗口容错、验证码防重放）；关闭需口令+验证码。

## 部署到 Cloudflare（用户操作，约 5 分钟）

需要自己的 Cloudflare 账号（免费计划即可）。本仓库未包含任何账号凭据，
也尚未部署到任何账号。

```bash
cd web && npm install && cd ../server && npm install
npx wrangler login
npx wrangler secret put ADMIN_PASSWORD   # 面板管理员口令，自己定
npx wrangler secret put SESSION_SECRET   # 会话签名密钥，建议 32+ 位随机串
npm run deploy   # 先自动构建 web/ 到 server/public/，再 wrangler deploy
```

部署后拿到 `https://nodepulse.<你的子域>.workers.dev`（也可绑自己的域名）。
打开面板，用 `ADMIN_PASSWORD` 登录。

Agent 二进制随面板同源发布在 `server/public/agent/`（
`nodepulse-agent-x86_64` / `nodepulse-agent-aarch64` + 各自 `.sha256`，
均为静态 musl 二进制，不依赖系统 glibc 版本，CentOS 7 / Debian 11 等
老系统可直接运行）。更新 Agent 版本：重建二进制后覆盖对应文件、
重新生成 `.sha256`，再 `npm run deploy` 即可；
已装 Agent 不会自动更新，需在 VPS 上重跑一键命令或手动替换二进制。

## 添加服务器

1. 面板点「添加服务器」，填名称，得到一键安装命令（token 只显示这一次）。
2. 在 VPS 上以 root 执行该命令：它会下载 Agent 二进制、写
   `/etc/nodepulse/agent.env`（权限 600）、装 systemd 服务并启动。
   - 二进制由面板同源托管：脚本按 `uname -m` 从
     `<面板域名>/agent/nodepulse-agent-<x86_64|aarch64>` 下载静态 musl
     二进制并校验同目录 `.sha256`，校验失败中止。也可用
     `NODEPULSE_BINARY=<本地路径>` 离线安装（或
     `NODEPULSE_DOWNLOAD_URL=<直链>`，直链旁须有 `<直链>.sha256`，
     或用 `NODEPULSE_SHA256` 给期望哈希）。
3. 回到面板，卡片变在线即成功。终端需在详情页逐台手动开启。

手动运行 Agent（不用 systemd 时）：

```bash
NODEPULSE_SERVER=https://<面板域名> NODEPULSE_SERVER_ID=<id> \
NODEPULSE_TOKEN=<token> ./nodepulse-agent
# 或参数形式：./nodepulse-agent --server https://<面板域名> --id <id> --token <token>
```

## 本地开发

```bash
# 面板构建（产物写入 server/public/，保留 install.sh 与 agent/ 二进制）
cd web && npm install && npm run build

# 服务端 + 面板产物
cd ../server && npm install
cp .dev.vars.example .dev.vars   # 填本地 ADMIN_PASSWORD / SESSION_SECRET
npm run dev                      # http://127.0.0.1:8787
# 前端热更新开发：另开终端 cd web && npm run dev（/api、/ws 代理到 8787）

# Agent（另开终端；需要 Rust 工具链）
cd agent && cargo build --release
NODEPULSE_SERVER=http://127.0.0.1:8787 NODEPULSE_SERVER_ID=<id> \
NODEPULSE_TOKEN=<token> ./target/release/nodepulse-agent
```

## 测试

```bash
# 1) 服务端自测（模拟 Agent，60 项断言，含多终端/限额/重连回放/cf 字段/延迟/断线 term_waiting）
#    本地模拟 request.cf：在 .dev.vars 加 NP_SIMULATE_NET=<JSON>（仅 localhost 生效）
#    并以 EXPECT_NET=1 npm run test:e2e 运行，断言地区/IP/ASN 注入与持久化
#    新功能自测（分组/告警事件卡/告警 mock/TOTP，36 项）：node server/tests/e2e-features.mjs
#    需 .dev.vars 含 ALERT_TG_API_BASE=http://127.0.0.1:9911 与 ALERT_OFFLINE_DELAY_MS=3000
cd server && npm run dev        # 终端 1
cd server && npm run test:e2e   # 终端 2

# 2) Agent 自测（本地 WS 测试服务端，含终端 echo / resize / 重连 / CONNECT 代理）
python3 agent/tests/test_agent.py

# 3) 全链路（真实 Agent + 本地服务端，含 RSS 实测）
cd server && npm run dev        # 终端 1
node tests/e2e-full.mjs         # 终端 2，口令读 server/.dev.vars
```

实测结果见 [REPORT.md](REPORT.md)。

## 安全说明

- **终端 = 远程执行权限**。能登录面板并开启终端的人，就能在该服务器上以
  Agent 运行用户（默认 root）执行任意命令。请用强口令，不要把面板暴露给
  不信任的人；终端默认关闭，只对需要的服务器开启。
- 每台服务器一个 token，服务端只存 SHA-256 hash，明文仅创建时返回一次；
  token 泄露后在面板删除该服务器并重建。Agent 配置文件权限 600。
- Agent 只出站连接服务端，不监听任何端口；连接走 WSS/TLS。
- MVP 为单用户：一个管理员口令。多人/权限分级、Passkey/2FA、终端端到端
  加密为后续版本事项。

## 架构与协议

```
VPS Agent ──出站 WSS──▶ Worker + Durable Object(Hub) ──WSS──▶ 浏览器面板
                              │ DO SQLite（servers / metrics 降采样）
                              └── 静态面板 public/ 同源托管
```

- Agent 连 `GET /ws/agent`（`Authorization: Bearer <token>` + `X-Server-Id`），
  先发 `hello`（主机名/OS/内核/CPU），之后每 5 秒发 `metrics` JSON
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
- DO 使用 WebSocket Hibernation API，空闲连接休眠不计 duration；
  指标每台每 30 秒最多入库一条，保留 7 天。

## 服务器详情分组标签

详情抽屉改为四标签（pill 样式，选中黑底白字）：**概览**（指标格 +
uPlot 24 小时趋势 + 双列系统信息 + 分享/打开终端入口）、**终端**
（权限开关、新建终端、本机终端会话列表可打开/关闭，标签带运行中
计数徽标）、**告警**（该服务器告警消息卡片，复用告警中心数据按
server 过滤，标签带进行中计数徽标）、**设置**（改名、分组、终端
权限、分享卡、删除危险区）。默认打开概览；告警中心点卡直达告警
标签。切换标签不销毁终端会话与图表实例（回概览重绘尺寸），Esc
关闭与背景滚动锁定不变；移动端抽屉近全宽、标签横滑。

## 前端架构（React + HeroUI）

- `web/`：Vite + React 19 + TypeScript + Tailwind CSS v4 + HeroUI v3
  （`@heroui/react` + `@heroui/styles`，无 Provider；CSS 顺序为
  Tailwind → HeroUI → 面板玻璃样式，主题变量改为近黑 accent，保留
  浅灰底 + 单色层次 + 真毛玻璃，不使用 HeroUI 默认紫/蓝风）。
- 组件：`web/src/App.tsx`（登录/TOTP、侧边栏/移动底栏、统计卡、分组
  节点区、详情抽屉四标签、告警中心、分享卡、设置、添加服务器、终端
  Dock 外壳）、`web/src/components/cards.tsx`（节点卡/告警卡）、
  `web/src/components/charts.tsx`（uPlot sparkline/详情趋势命令式封装）。
- 状态/协议：`web/src/lib/terminal.ts` 为框架无关多终端管理器
  （xterm/FitAddon、帧协议、回放、排队输入、重连）；`lib/share.ts`
  绘制 1200×630 分享卡；`lib/format.ts` / `lib/types.ts` 为格式化与类型。
  WebSocket snapshot/metrics/online/offline/alert_event/terminal 帧协议
  与服务端 API 均未改变。
- 构建：`cd web && npm run build` 输出 hashed JS/CSS 到
  `server/public/assets/` 并清理旧 hash，`emptyOutDir:false` 保留
  `install.sh` 与 `agent/` 双架构二进制+sha256。`cd server && npm run deploy`
  会先自动构建前端再部署；仅部署已有产物可用 `npm run deploy:assets-only`。
  构建产物随仓库提交（与旧原生前端惯例一致），`web/node_modules` 不提交。
- 浏览器全流程验证：本地 dev + 模拟/真实节点后
  `cd web && node scripts/verify.mjs`（登录、总览、详情四标签、终端
  多开+vi、告警、分享卡、设置、添加服务器、移动端、控制台错误检查）。
