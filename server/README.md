# FeatherProbe 羽毛探针 · 服务端与面板

Cloudflare Worker + 单个 Durable Object（`Hub`，`idFromName("hub")`，单用户 MVP）
+ 同源静态面板（`public/`，vanilla JS，无构建步骤；xterm.js 本地 vendored 在
`public/vendor/`，无 CDN 依赖）。

Agent 出站 WSS 连 `/ws/agent` 上报指标；浏览器面板经 `/ws/browser` 实时看
卡片/详情曲线/终端/分享卡。协议细节见[架构与协议](../docs/development.md#架构与协议)和 [Worker 源码](src/index.js)。

## 本地开发

```bash
cd server
npm install
cp .dev.vars.example .dev.vars   # 填本地 ADMIN_PASSWORD / SESSION_SECRET
npm run dev                      # wrangler dev --local，http://127.0.0.1:8787
```

打开面板，用 `.dev.vars` 里的 `ADMIN_PASSWORD` 登录 → 添加服务器 →
复制一键安装命令到 VPS 执行（或手动运行 Agent）。

## 首次安装与现有站点

升级 FeatherProbe 时保留原有 Worker 名、域名、密钥及 Durable Object 绑定。项目默认使用 `featherprobe`，测试环境使用 `featherprobe-test`。用量统计的 `CF_WORKER_NAME` 仍填实际的脚本名。

新站可使用安装向导。在空实例上保留 `ADMIN_PASSWORD` 未设置，分别生成两个不同的随机串，例如独立运行两次 `openssl rand -hex 32`。将第一个保存为 `SESSION_SECRET`，第二个保存为 `SETUP_TOKEN`。会话密钥至少 32 个字符，安装码为 32 至 256 个可见 ASCII 字符，不含空格。线上用 Wrangler 交互录入，本地用 `.dev.vars`。

```bash
npx wrangler secret put SESSION_SECRET
npx wrangler secret put SETUP_TOKEN
npm run deploy
```

使用 HTTPS 打开面板（本机调试可用 localhost 或 127.0.0.1），输入安装码并设置 15 至 128 个字符的管理员密码。密码不可与密钥或安装码相同。面板只保留加盐的密码校验值。保存前须阅读并勾选同意[《FeatherProbe 羽毛探针软件许可协议》1.0](../LICENSE)，可在向导中打开本站 `/LICENSE.txt` 全文。

**参与安装统计**单独选择，默认不勾选。首次配置成功后，面板在自己的 Hub 中记录协议版本、接受时间和统计选择。仅勾选时，浏览器才会通过本地沙箱尝试向 `https://console.featherprobe.com/api/install` 发送一次[安装统计](../docs/project-console.md#安装数量与隐私边界)。失败不重试，不影响安装。已有站点和使用 `ADMIN_PASSWORD` 跳过向导的实例不补报。

首次设置成功后，安装入口关闭，可移除 `SETUP_TOKEN`。安全模式可绑定验证器（TOTP）或 Telegram，也可跳过，日后从设置补充。跳过时仍需完成二次验证才能授权终端。

已有站点继续按原方式登录。配置了 `ADMIN_PASSWORD` 时优先使用该口令，安装向导不会出现。请保留原有密钥，删除口令不会让已有站点再次开放安装。

## 仪表盘

- 运行 `npm run preview:atlas` 打开本地演示，包含 16 台模拟服务器、10 个地区和示例广告。数据仅用于预览。使用 `npm run dev` 才会连接本地 Hub。
- [流量对账演示](http://127.0.0.1:17858/?demo=traffic)为每个网卡和时区组合预置一周模拟数据，方便切换比较。真实节点首次启用新组合后才开始积累数据。
- 演示启动后可直接体验[验机清单](http://127.0.0.1:17858/?demo=inspection)和[告警交接](http://127.0.0.1:17858/?demo=handoff)。两条演示链接仅对本地模拟面板有效。`npm run test:dashboard` 会在安装 Chrome 和 `playwright-core` 后测试仪表盘和两种摘要。
- 在线服务器的平均 CPU、平均内存和上下行速率由实时快照计算。已登录接口 `GET /api/overview` 将现有 24 小时样本按分钟汇总，Hub 最多缓存 5 分钟。流量按每条速率样本覆盖 30 秒估算，缺失时段不补算，不能作为运营商账单。图表可切换 1、6 或 24 小时。
- 地球使用 Agent 连接的出口网络位置，将 [Cloudflare 位置字段](https://developers.cloudflare.com/workers/runtime-apis/request/) 中的经纬度取到小数点后一位。仅有国家或地区时使用该地区的代表点，未知位置可从位置列表查看。旧节点下次重连时更新位置。地图数据随面板加载，无需向第三方地图服务发送 IP。
- 地球约 90 秒自转一圈。悬停、拖动时暂停，可手动暂停、复位或放大。系统开启减少动态效果时默认静止。点击标记可查看同一位置的服务器、打开详情或筛选列表。

## 胶囊配色

只在 [public/capsules.css](public/capsules.css) 修改颜色。[明暗对照表](../docs/capsules.html) 可在本地浏览器直接打开，读取同一份样式，显示实际色值并标出对比度低于 4.5∶1 的组合。

- `--pill-<用途>-fg` 和 `--pill-<用途>-bg` 分别控制文字与背景。`light-dark()` 中第一个值用于浅色，第二个用于深色。导出的分享卡固定使用浅色。
- 在线、成功和已恢复用 `success`，离线和失败用 `danger`，告警、受限和待处理用 `warning`，进行中和可更新用 `info`。停用、未配置、版本和计数用 `neutral`，推荐和广告用 `accent`。筛选项分别用 `selected` 和 `idle` 表示选中与未选中。
- 新标签可写成 `<span data-pill="success">已启用</span>`，组件自行设置间距和圆角。保留文字或图标，让用户能直接识别含义。
- 面板和公开报告直接加载同一份色板。

本地运行 `npm run test:capsules` 检查页面引用。安装 Chrome 与 `playwright-core` 后还会校验明暗主题的实际渲染颜色。

## 官方服务与更新检查

**[面板接入文档](../docs/project-console.md)** · [插件目录接口](../docs/project-console.md#插件目录接入) · [插件 JSON 示例](../docs/project-plugins.example.json)

所有面板均自动从 `https://console.featherprobe.com` 获取公告、轮播广告、面板版本和插件目录。新版忽略旧变量 `PROJECT_URL`。登录后打开「设置 → 面板偏好」，可分别查看「公告与面板更新」和「插件目录」的同步状态。首次安装统计仍由用户单独选择。

在插件商店点击「刷新目录」可立即检查插件更新。安装或更新需选择目标服务器并确认，Agent 在安装前验证签名和文件摘要。插件下架后，已安装的版本仍可在节点上管理和卸载。

<a name="指标上报间隔心跳"></a>
## Agent 版本与流量

首次登录并打开 HTTPS 面板后，Hub 每 6 小时从 GitHub 检查一次 Agent 正式版，无需 GitHub 令牌。旧变量 `AGENT_UPDATES=off` 不再关闭定时检查。面板只用通过[发布校验](../docs/github-releases.md#agent-更新清单)的版本生成命令，升级由管理员手动执行。

服务器卡片的「本期流量」约每 30 秒更新。统计复用网卡累计字节和已有指标写入，按节点的购买日每月重置。服务器概览支持[查看近 7 天流量和对账](../docs/operations.md#近-7-天流量)。

登录后，`GET /api/servers/:id/history?hours=24&traffic=daily` 在趋势数据旁返回 `daily_traffic`。省略 `hours` 时只读取日明细。对象中的 `now`、`updated_at` 分别是 Hub 当前时间和最近有效读数的毫秒时间戳。没有读数时 `updated_at` 为 `null`。`days` 按节点结算时区从今天往前列出 7 天，包含 `date`、`rx_bytes`、`tx_bytes`、`total_bytes` 和 `partial`，缺测时字节数为 `null`。仅可见且订阅该节点详情的浏览器会随采样帧收到日明细。普通列表与公开墙不含日明细。

在「近 7 天流量 → 统计设置」保存时，面板通过 `PUT /api/servers/:id/traffic` 提交网卡名 `interface`（全部非回环网卡用 `null`）及固定 UTC 偏移 `offset_minutes`（默认 480）。变更写入操作日志，响应包含 `traffic` 和 `daily_traffic`。选择单张网卡需要 Agent 0.17.0 或更高版本上报网卡列表。旧版仍可按全部网卡统计，并可设置结算时区。服务商用量只在浏览器中对比。

## 指标采样和自适应上报

在「设置 → 面板偏好」选择默认指标采样间隔。初始为「沿用本机」，保留已有节点的本地秒数，新安装默认 5 秒。选择 2 秒或 5 秒后，仅「跟随全局」的节点同步变化。在「添加服务器」或「服务器详情 → 设置」可以给单台节点固定 2 秒或 5 秒，也可以恢复「跟随全局」。

在线切换需要 Agent 0.4.0 或更高版本。旧版仍能监控，Agent 0.3.0 已支持获授权的签名插件安装与更新。发布新版本后，已有节点的 Agent 不会自动更新。原脚本安装的 systemd 节点由管理员按[升级 Agent](../README.md#升级-agent)手动执行 `--upgrade`，保留本地间隔和插件授权。升级会重启服务。

| 已登录接口 | 字段 | 用途 |
| --- | --- | --- |
| `GET /api/settings/reporting`、`PUT /api/settings/reporting` | `seconds` | 全局值为数字 `2`、`5` 或 `null`（沿用本机） |
| `POST /api/servers`、`PATCH /api/servers/:id` | `report_interval` | 单节点值为数字 `2`、`5` 或 `null`（跟随全局）。省略时创建默认跟随全局，更新保留原选择 |

`GET /api/servers` 和浏览器 `snapshot` 都带 `reporting.seconds`。每台服务器的 `report_effective` 是目标秒数，按单台、全局、本机依次取值，未知时回退到 5。当前连接通过 `hello` 声明 `report_interval_v1` 和本地 `report_interval_secs` 后，`report_supported` 为真。离线或旧版节点的 `report_actual` 为 `null`。

Hub 通过 `set_report_interval` 下发需要改变的秒数，显式 `seconds: null` 指示恢复本地值。等待期间 `report_pending` 为真，`report_actual` 保留上次确认值。收到匹配的 `report_interval` 回执后才更新实际秒数。浏览器通过 `reporting_updated` 和 `server_updated` 接收变化。离线节点重连后同步，在线切换不改写 VPS 的配置文件，也不改变连接保活周期。

当 `report_adaptive` 为真时，`report_actual` 是确认过的基础间隔。面板通过 `metric_view` 同步可见性和详情节点，Hub 合并已登录窗口的需求，向支持 `adaptive_metrics_v1` 的 Agent 发送 `metric_demand`。默认总览 5 秒、详情 2 秒、无人查看 30 秒。查看详情不会修改保存的设置。终端或诊断期间目标节点自行保持实时上报。[协议与阈值规则](../agent/README.md#自适应上报)

## 插件商店

在服务器页打开「检测与报告 → 通知与定时」，可按节点配置 [Telegram / Webhook 通知、定时检测与告警规则](../docs/plugin-automation.md)。默认关闭，硬件测评保留逐次确认，SSH 统计保留独立授权。

[报告分享](../docs/plugin-standard.md#81-报告分享) 使用现有 Hub SQLite 和 `SESSION_SECRET`，无需额外绑定。公开页入口为 `/share`，只读取管理员创建的快照。使用 Node 22.13+ 在本目录运行 `npm run test:sharing` 可验证字段审核、公开页面、真实 Worker 接口和到期清理。已有 Chrome 和 `playwright-core` 时可用 `npm run test:sharing:ui` 验证面板、复制链接和撤销。

通用插件需要 Agent 0.5.0 或更高版本和 `plugin_generic_v1`。插件作者可参阅[社区投稿要求](../docs/community-plugins.md)。安装出现问题时，请核对[版本与下载校验](../docs/github-releases.md)。

面板支持[硬件测评逐次确认](../docs/plugin-standard.md#73-硬件测评逐次确认)。在此目录运行 `npm run test:benchmark` 即可使用临时签名与本地模拟节点验证。硬件测评 0.2.0 支持单测网络及联测，运行要求 Agent 0.12.0 或更高版本并上报 `plugin_benchmark_v1`。

系统性能诊断和安全巡检 0.2.0 支持可选的 [SSH 登录失败统计](../collectors/ssh-summary/README.md)。Agent 0.11.0 起支持在商店按节点安装或卸载采集器。安装、卸载和每次读取都需要独立的 TOTP 或 Telegram 确认。0.9.0 和 0.10.0 的本机配置继续有效。详见[权限分级与接口](../docs/plugin-permissions.md)。

[回程线路检测](../plugins/backtrace/README.md) 由所选 Linux 节点执行。插件 0.2.0 需要 Agent 0.7.0 或更高版本。非特权 ping 不可用时，仅已审核并固定摘要的回程版本可由已授权 Agent 代测。Agent 保留固定目标列表，面板不能指定任意地址。HTTPS 路由跟踪和 Media 继续按各自的版本要求运行。

[系统性能诊断 0.2.0](../plugins/load/README.md) 沿用 `featherprobe-load`，最低需要 Agent 0.5.0。默认请求为 `{"seconds":1,"processes":"top"}`。若无需进程排行，选择「仅系统指标」（`processes=summary`），插件会跳过进程采集。登录后的报告与 JSON 导出可包含进程短名称、PID 和占用量。Hub 在保存公开快照前移除两组进程排行。

## 日志审计

Hub 在现有 DO SQLite 上自动迁移。登录设备管理、Telegram 私聊提醒和脱敏 CSV 无需更新 Agent。可选的 R2 增量归档需要绑定独立私有桶及密钥。已有测试环境用 `npm run deploy:test` 保留测试站绑定和账号用量变量。接口、保留规则和解密步骤见[日志审计](../docs/audit.md)。

## Cloudflare 用量

「设置 → CF 用量」提供自动授权和手动配置。自建 HTTPS 面板可使用 FeatherProbe Usage Connect，无需注册客户端。用户确认后才会连接。也可将只读分析令牌作为 Worker Secret 保存，或跳过接入。已登录接口为 `GET /api/settings/usage?day=today` 或 `day=yesterday`。参见[数据去向、配置步骤与撤销方法](../docs/cloudflare-usage.md)。

## 自测

下列命令默认使用临时本地 Worker，无需配置真实的管理员口令、Bot 或 VPS。

```bash
npm run test:setup
npm run test:project
npm run test:telegram
npm run test:features
npm run test:interval
npm run test:phase2
npm run test:usage
EXPECT_NET=1 npm run test:e2e
```

浏览器回归使用 Chrome 和 `playwright-core`，分别运行 `npm run test:setup:ui`、`npm run test:dashboard` 和 `npm run test:project:ui`。

终端回归测试会等待真实 TOTP 轮换，耗时约两分钟。指定已有本地实例运行 features 或 e2e 时，请使用一次性空环境，显式设置 `BASE_URL`、`ADMIN_PASSWORD` 和 `NP_TEST_ISOLATED=1`。

## 部署到 Cloudflare

使用 GitHub 自动部署时请按[Workers 快速部署指南](../docs/cloudflare-github.md)从仓库根目录构建。下方命令用于手动部署，使用 `server/wrangler.toml`。

以下示例直接预设管理员口令。新站如需在浏览器中设置密码，请在 Wrangler 登录后改用[安装向导的配置](#首次安装与现有站点)。

```bash
cd server
npm install
npx wrangler login
npx wrangler secret put ADMIN_PASSWORD    # 面板管理员口令
npx wrangler secret put SESSION_SECRET    # 会话签名密钥，建议 32+ 位随机串
npm run deploy                            # wrangler deploy
```

`wrangler.toml` 已含：Worker 入口、静态资源（`public/`，仅 API、WebSocket、分享页和发布文件访问限制优先进入 Worker）、
Durable Object binding 与 `new_sqlite_classes` migration。部署后把域名绑到
Worker（或用 `*.workers.dev`），Agent 的 `--server` 地址即该域名。

注意：

- 密钥可在 Worker 的「设置 → 变量和机密」中选择 Secret 类型，也可用 `wrangler secret put` 设置，不要写进 `wrangler.toml` 或提交 `.dev.vars`（已 gitignore）。
- 「添加服务器」生成的命令通过 HTTPS 从 [GitHub Releases](https://github.com/milo-dev-tools/featherprobe/releases) 获取 `featherprobe-agent-v0.17.0/install.sh`。命令先使用面板内置的 SHA-256 验证脚本，脚本再核对本机架构对应的程序摘要。`--interval` 使用节点当前目标值，手动启动时可用 `FEATHERPROBE_INTERVAL`，原有 `FEATHERPROBE_INTERVAL` 仍有效。
- Agent 直接从相应插件的版本标签下载发布件。保留 `public/agent/`、`public/plugins/` 中的本地核验文件和历史记录，`.assetsignore` 将二进制排除在静态资源部署之外。面板不提供二进制下载代理。`public/install.sh` 和仓库根脚本保持同步。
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
  细节见[保活与终端](../docs/development.md#保活与终端)。
- **存储** DO SQLite 保存节点、指标、终端会话、告警、插件与鉴权记录。
  每次上报都实时广播并在内存更新最近接收时间。按服务端接收时间，每台约每 30 秒采样一次，相邻两点合并写入。休眠后 `snapshot` 合并连接附件的待写点和 SQLite 数据。断线时补写待写点及最近接收时间。
  历史保留 7 天，每 10 分钟按组归档，旧数据无需回填。每小时最多清理一次过期记录，包括离线节点的最后一组。[免费版用量与升级说明](../docs/cloudflare-usage.md#免费版用量回放)
- **鉴权** 使用口令或绑定的 Telegram 登录，HttpOnly 会话 Cookie 有效期为 7 天，退出后立即失效。终端还需要单独授权，见[设置及验证流程](../docs/telegram-auth.md)。Agent 使用 Bearer token 和 `X-Server-Id`。
- **在线判定**：有 Agent WS 连接即在线，断开即推送 offline。
