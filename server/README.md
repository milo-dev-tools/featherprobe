# NodePulse 服务端 + 面板

Cloudflare Worker + 单个 Durable Object（`Hub`，`idFromName("hub")`，单用户 MVP）
+ 同源静态面板（`public/`，vanilla JS，无构建步骤；xterm.js 本地 vendored 在
`public/vendor/`，无 CDN 依赖）。

Agent 出站 WSS 连 `/ws/agent` 上报指标；浏览器面板经 `/ws/browser` 实时看
卡片/详情曲线/终端/分享卡。协议细节见仓库根 README与
`src/index.js` 头部注释。

## 本地开发

```bash
cd server
npm install
cp .dev.vars.example .dev.vars   # 填本地 ADMIN_PASSWORD / SESSION_SECRET
npm run dev                      # wrangler dev --local，http://127.0.0.1:8787
```

打开面板，用 `.dev.vars` 里的 `ADMIN_PASSWORD` 登录 → 添加服务器 →
复制一键安装命令到 VPS 执行（或手动运行 Agent）。

## 项目管理（可选）

项目维护者可独立部署[项目管理端](../docs/project-console.md)，管理安装域名、定时广告、公告和面板 / Agent 版本。自建面板默认关闭接入，仅在配置管理端地址后获取内容。安装统计需另外开启，仅登记完整域名并去重。版本比较在面板本地完成，升级由管理员执行。


## 指标上报间隔（心跳）

在「设置 → 面板偏好」选择默认上报间隔。初始为「沿用本机」，保留已有节点的本地秒数，新安装默认 5 秒。选择 2 秒或 5 秒后，仅「跟随全局」的节点同步变化。在「添加服务器」或「服务器详情 → 设置」可以给单台节点固定 2 秒或 5 秒，也可以恢复「跟随全局」。

在线切换需要 Agent 0.4.0 或更高版本。旧版仍能监控，Agent 0.3.0 已支持获授权的签名插件安装与更新。发布新版本后，已有节点的 Agent 不会自动更新。原脚本安装的 systemd 节点由管理员按[升级 Agent](../README.md#升级-agent)手动执行 `--upgrade`，保留本地间隔和插件授权。升级会重启服务。

| 已登录接口 | 字段 | 用途 |
| --- | --- | --- |
| `GET /api/settings/reporting`、`PUT /api/settings/reporting` | `seconds` | 全局值为数字 `2`、`5` 或 `null`（沿用本机） |
| `POST /api/servers`、`PATCH /api/servers/:id` | `report_interval` | 单节点值为数字 `2`、`5` 或 `null`（跟随全局）。省略时创建默认跟随全局，更新保留原选择 |

`GET /api/servers` 和浏览器 `snapshot` 都带 `reporting.seconds`。每台服务器的 `report_effective` 是目标秒数，按单台、全局、本机依次取值，未知时回退到 5。当前连接通过 `hello` 声明 `report_interval_v1` 和本地 `report_interval_secs` 后，`report_supported` 为真。离线或旧版节点的 `report_actual` 为 `null`。

Hub 通过 `set_report_interval` 下发需要改变的秒数，显式 `seconds: null` 指示恢复本地值。等待期间 `report_pending` 为真，`report_actual` 保留上次确认值。收到匹配的 `report_interval` 回执后才更新实际秒数。浏览器通过 `reporting_updated` 和 `server_updated` 接收变化。离线节点重连后同步，在线切换不改写 VPS 的配置文件，也不改变连接保活周期。

## 插件商店

[报告分享](../docs/plugin-standard.md#81-报告分享) 使用现有 Hub SQLite 和 `SESSION_SECRET`，无需额外绑定。公开页入口为 `/share`，只读取管理员创建的快照。使用 Node 22.13+ 在本目录运行 `npm run test:sharing` 可验证字段审核、公开页面、真实 Worker 接口和到期清理。已有 Chrome 和 `playwright-core` 时可用 `npm run test:sharing:ui` 验证面板、复制链接和撤销。

通用插件需要 Agent 0.5.0 或更高版本和 `plugin_generic_v1`。正式目录由[通用插件发布工具](../docs/plugin-standard.md#通用插件上架命令)离线生成。请先按[GitHub 发布流程](../docs/github-releases.md)上传、核验对应版本，再部署新的 Worker 目录。

[回程线路检测](../plugins/backtrace/README.md) 由所选 Linux 节点执行。插件 0.2.0 需要 Agent 0.7.0 或更高版本。非特权 ping 不可用时，仅已审核并固定摘要的回程版本可由已授权 Agent 代测。Agent 保留固定目标列表，面板不能指定任意地址。原有 HTTPS 路由跟踪、负载快照和 Media 继续按各自的版本要求运行。

## 日志审计

Hub 在现有 DO SQLite 上自动迁移。登录设备管理、Telegram 私聊提醒和脱敏 CSV 无需更新 Agent。可选的 R2 增量归档需要绑定独立私有桶及密钥。已有测试环境用 `npm run deploy:test` 保留测试站绑定和账号用量变量。接口、保留规则和解密步骤见[日志审计](../docs/audit.md)。

## Cloudflare 用量

「设置 → CF 用量」使用已登录接口 `GET /api/settings/usage?day=today` 或 `day=yesterday`。未配置时显示接入提示，监控和终端可继续使用。参见[账号范围、密钥、部署与统计规则](../docs/cloudflare-usage.md)。

## 自测

下列命令默认使用临时本地 Worker，无需配置真实的管理员口令、Bot 或 VPS。

```bash
npm run test:telegram
npm run test:features
npm run test:interval
npm run test:phase2
npm run test:usage
EXPECT_NET=1 npm run test:e2e
```

终端回归测试会等待真实 TOTP 轮换，耗时约两分钟。指定已有本地实例运行 features 或 e2e 时，请使用一次性空环境，显式设置 `BASE_URL`、`ADMIN_PASSWORD` 和 `NP_TEST_ISOLATED=1`。

## 部署到 Cloudflare

需要自己的 Cloudflare 账号（免费计划即可，DO SQLite 免费层可用）：

```bash
cd server
npm install
npx wrangler login
npx wrangler secret put ADMIN_PASSWORD    # 面板管理员口令
npx wrangler secret put SESSION_SECRET    # 会话签名密钥，建议 32+ 位随机串
npm run deploy                            # wrangler deploy
```

`wrangler.toml` 已含：Worker 入口、静态资源（`public/`，`run_worker_first`）、
Durable Object binding 与 `new_sqlite_classes` migration。部署后把域名绑到
Worker（或用 `*.workers.dev`），Agent 的 `--server` 地址即该域名。

注意：

- secrets 只用 `wrangler secret put` 设置，不要写进 `wrangler.toml` 或提交 `.dev.vars`（已 gitignore）。
- 「添加服务器」生成的命令通过 HTTPS 从 [GitHub Releases](https://github.com/milo-dev-tools/nodepulse/releases) 获取 `nodepulse-agent-v0.8.0/install.sh`。命令先使用面板内置的 SHA-256 验证脚本，脚本再核对本机架构对应的程序摘要。`--interval` 使用节点当前目标值，手动启动时对应 `NODEPULSE_INTERVAL`。
- Agent 0.8.0 起直接从相应插件的版本标签下载发布件。需要插件端到端测试时先[恢复测试文件](../docs/github-releases.md#恢复测试文件)。`.assetsignore` 将二进制排除在静态资源部署之外。旧版 Agent 使用原同源地址时，Worker 仅为批准的文件转发下载。`public/install.sh` 和仓库根脚本保持同步。
- 每台服务器的 token 只在创建时明文返回一次，服务端仅存 SHA-256 hash；丢了只能删掉重建。
- 终端默认逐台关闭，在详情页通过 TOTP 或 Telegram 授权后才能新建；多开上限每台
  4 个、总共 16 个，超限面板有中文提示。关权限/删服务器会关掉该台全部会话。

## 设计要点

- **WebSocket Hibernation**：`ctx.acceptWebSocket` + tags（`agent` / `agent:<id>` /
  `browser`）+ `serializeAttachment`（浏览器 attachment 存订阅的
  `term_sessions` 与待回放 `pending_replays`），休眠唤醒后靠 attachment +
  SQLite 注册表恢复终端路由；无 `setInterval` 保活。
- **多终端会话**：注册表 `term_sessions` 存 DO SQLite；浏览器断开不结束
  会话，重连 snapshot 带注册表、面板自动 `term_attach` 接回并回放 Agent
  侧 64KB 缓冲；Agent hello 带存活会话列表与注册表对账（只清理连接建立
  前创建的行，避免与新建会话竞态）。二进制帧头带 session_id 路由，协议
  细节见仓库根 README。
- **存储** DO SQLite 保存节点、指标、终端会话、告警、插件与鉴权记录。
  每次上报都实时广播并在内存更新最近接收时间。按服务端接收时间，每台每 30 秒最多写入一条历史并同步 `last_seen`，断线时补写最近接收时间。休眠后 `snapshot` 用 SQLite 最近一条兜底。
  历史保留 7 天。Hub 在写入历史时每小时最多清理一次过期记录，通过 `(server_id, ts)` 索引覆盖在线和离线节点。
- **鉴权** 使用口令或绑定的 Telegram 登录，HttpOnly 会话 Cookie 有效期为 7 天，退出后立即失效。终端还需要单独授权，见[设置及验证流程](../docs/telegram-auth.md)。Agent 使用 Bearer token 和 `X-Server-Id`。
- **在线判定**：有 Agent WS 连接即在线，断开即推送 offline。
