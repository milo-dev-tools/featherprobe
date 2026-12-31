<img src="server/public/mark.svg" alt="" width="72" height="72" align="right">

# FeatherProbe 羽毛探针

**官网** [www.featherprobe.com](https://www.featherprobe.com) · [软件许可协议](LICENSE)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://fun.featherprobe.com/deploy)　[直达 Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/milo-dev-tools/featherprobe) · [连接自己的 GitHub 仓库](docs/cloudflare-github.md#直接连接仓库)

**自托管的 Linux VPS 验机与监控面板。** 新机到手查 IP 和回程线路，日常看多台机器的负载和流量，出故障时把告警摘要发给服务商。

面板部署在你自己的 Cloudflare 账号里，目前支持一名管理员。每台 VPS 运行一个 Rust Agent，主动通过 WSS 连接面板，无需为探针开放入站端口，NAT 后的机器也能接入。

[服务器森林](#服务器森林) · [本地体验](#不装-agent能先试用吗) · [权限与隐私](#只做监控需要给面板哪些权限) · [资源与费用](#agent-有多大cloudflare-免费版够用吗) · [快速部署](#如何接入第一台-vps) · [升级 Agent](#升级-agent) · [发布版本](https://github.com/milo-dev-tools/featherprobe/releases)

![羽毛探针仪表盘，展示 16 台模拟服务器的在线状态、地区分布、网络吞吐和最近告警](docs/images/overview.png)

<a name="主要功能"></a>
<a name="先做一次验机或告警交接"></a>
<a name="服务器详情分组标签"></a>
<a name="分组--告警中心--告警通知--两步验证"></a>

## 什么时候能用上羽毛探针？

| 遇到的问题 | 在面板里怎么做 |
| --- | --- |
| 新机到手，先测什么？ | 打开「服务器 → 详情 → 验机与插件」，按需检测 IP 质量、回程线路、服务可达性和硬件性能。核对检测时间后，复制验机摘要。[查看验机清单](docs/images/inspection.png) |
| 哪台机器掉线了？ | 在仪表盘查看离线节点和最近告警。需要主动提醒时，在设置中开启 Telegram 或 Webhook 通知。 |
| 想给别人看机器的状态，又不想给面板密码？ | 管理员可开启[服务器森林](#服务器森林)，分享只读的 `/wall` 链接。开启后所有节点都会公开。 |
| 健康分为什么变了？ | 点击节点的健康分，查看 CPU 与负载、内存与 Swap、磁盘与 I/O、网络质量、运行稳定性和系统压力的扣分原因。未采集的指标不参与评分。 |
| 哪些 VPS 快到期了？ | 在节点设置中填写购买日期和续费周期，按月或按年提醒。 |
| 机器突然变慢，先查哪里？ | 打开节点概览，对照过去 24 小时的 CPU、内存和网络趋势。卡顿仍在持续时，运行[系统性能诊断](plugins/load/README.md)查看虚拟化抢占、I/O 等待和进程占用。 |
| 提工单时，如何描述故障？ | 在「告警」中点「交接摘要」，复制故障时间和恢复状态。超阈值告警还包含读数与峰值。默认隐藏服务器名。[查看交接示例](docs/images/handoff.png) |

两种摘要都在浏览器中生成。复制文本不会发布报告，转发后也无法撤回。需要让别人查看检测明细时，可单独生成[限时只读链接](docs/plugin-store.md#分享检测报告)，默认有效 24 小时，支持提前撤销。

## 服务器森林

一台服务器一棵树。稳定运行满 1 小时，新芽长成树苗。累计 1 天长成小树，7 天长成大树，30 天开始结果。掉线或出现告警，树会暂停生长，恢复稳定后接着长。

点一棵树，就能看到这台机器的资源用量和距离下一阶段还差多久。想对照几台机器的指标，切到卡片视图就行。天空中有飞过的鸟群，山谷和树木会按访客当地时间换季。

![六台模拟服务器在春、夏、秋、冬的森林视图，左上为春季，右下为冬季](docs/images/forest-seasons.png)

**公开墙默认关闭。** 在「设置 → 面板偏好 → 公开状态墙」确认开启后，点击「复制链接」即可分享。旧版没有这个开关，升级后要重新开启才能继续分享。已有节点无需升级 Agent。[查看公开范围和生长规则](docs/user-guide.md#服务器森林)

## 个人使用免费吗？

**源码公开，个人非商业自用免费。** 你可以修改源码、自行部署、监控自己的多台 VPS，也可以把检测报告或只读链接发给服务商排障。

企业及其他组织内部使用、商业使用、为他人提供托管或代监控服务，以及再分发源码、安装包或修改版，都须事先取得书面授权。详见[软件许可协议](LICENSE)。授权事宜可通过 [GitHub Issues](https://github.com/milo-dev-tools/featherprobe/issues) 咨询，请勿公开敏感信息。

## 不装 Agent，能先试用吗？

可以。本地演示内置 16 台模拟服务器，无需 Cloudflare 账号或真实 VPS。在电脑上准备 Git、Node.js 22.19 或更高版本和 npm，然后下载仓库并安装依赖。

```bash
git clone https://github.com/milo-dev-tools/featherprobe.git
cd featherprobe/server
npm ci
```

在同一目录运行 `npm run preview:atlas`。打开[本地仪表盘](http://127.0.0.1:17858/)，也可以直接体验[服务器森林](http://127.0.0.1:17858/wall)、[验机清单](http://127.0.0.1:17858/?demo=inspection)或[告警交接](http://127.0.0.1:17858/?demo=handoff)。本地演示已开启森林，仅监听本机回环地址。按 `Ctrl+C` 停止演示。

<a name="安全说明"></a>

## 只做监控，需要给面板哪些权限？

基础监控无需开启终端或插件管理。**保持终端关闭，生成安装命令前取消勾选「允许面板管理签名插件及可选的官方采集器」。**

- **终端默认关闭。** 标准安装下终端以 root 身份执行命令。建议首次设置时就绑定验证器或个人 Telegram 账号。绑定后，仅凭面板密码无法获得新的终端授权，必须使用新的 TOTP 动态码或通过已绑定的 Telegram 私聊确认。
- **终端授权仅限当前登录和目标节点。** 默认 12 小时，可选 24 小时。有效期内无需逐条确认命令。到期后新建或重连需要再次验证，已连接的终端仍可继续使用。要立即结束该节点的全部终端，请关闭它的终端开关。[查看授权规则](docs/telegram-auth.md#登录与终端)
- **插件管理在 HTTPS 面板中默认勾选。** 保留勾选后，面板可以管理签名插件，即使终端关闭也能运行已启用的检测。硬件测评、分地区测速和 SSH 登录失败统计另有确认步骤。[查看权限与撤销方法](docs/plugin-store.md#授权范围和撤销)
- **[分地区测速](plugins/regionspeed/README.md#社区下载)** 支持香港、英国、美国、芬兰多选。使用 Agent 0.16.0 或更高版本，在插件商店安装分地区测速 0.2.0，再到服务器页面运行。四地各选 10 MiB 合计最多 40 MiB，另计协议开销。调度服务和测速点可见服务器的出口 IP。

**数据去向**　Agent 将主机名、系统信息和指标发到你部署的 Worker，面板记录出口 IP 和网络位置。终端流量也经过 Worker。系统性能诊断默认回传进程短名称和 PID，可在检测前选择「仅系统指标」。运行联网检测时，目标服务会看到 VPS 的出口 IP。

**官方服务**　新装和升级后的面板都会自动从 [FeatherProbe 官方服务](docs/project-console.md)同步公告、广告、面板版本和插件目录，检查可用更新。同步请求可能带有 Worker 所属域名。安装插件或升级仍需管理员确认。[首次安装统计](docs/project-console.md#安装数量与隐私边界)单独选择，默认不勾选。

**[公开状态墙](docs/user-guide.md#服务器森林)**　开启后，任何人无需登录就能通过 `/wall` 和 `/api/public/wall` 查看所有现有和新增节点的名称、分组、地区、运营商、部分 IP 前缀、系统信息、运行指标和稳定时长。请先检查名称和分组中是否含有完整 IP、客户名或内部域名。

<a name="cloudflare-用量"></a>
<a name="指标上报间隔心跳"></a>

## Agent 有多大，Cloudflare 免费版够用吗？

[Agent 0.17.0](server/src/release-lock.json) 是独立的 Rust 程序。Linux x86_64 下载约 **2.37 MiB**，ARM64 约 **2.02 MiB**。这是文件大小，运行时内存会随终端会话和检测任务变化。

建议先用默认的 **5 秒采样间隔**。Agent 0.15.0 及以上版本与面板协商自适应上报后，在无人查看时仍按原频率检查指标，每 30 秒上报一次。打开总览恢复 5 秒，查看详情、使用终端或运行诊断时目标节点自动提至 2 秒。检测到 CPU、内存或磁盘超限及恢复时立即上报。历史保持 30 秒一个点，保存 7 天。0.14.0 仍按固定间隔上报。

[本地 24 小时回放](docs/cloudflare-usage.md#免费版用量回放)中，20 台健康节点的指标写入为 37,464 行，30 台为 56,184 行，分别占免费版每日写入额度的 37.5% 和 56.2%。实际容量还取决于告警、终端、插件和账号其他项目的用量。可[配置只读分析](docs/cloudflare-usage.md#连接自己的面板)，在「设置 → CF 用量」查看。

<a name="部署到-cloudflare用户操作约-5-分钟"></a>

## 如何接入第一台 VPS？

### 部署面板

**方式一　通过 GitHub 快速部署，无需本地开发环境**

1. 点击 [Deploy to Cloudflare](https://fun.featherprobe.com/deploy)。浏览器检查三个公开文件后会自动打开 Cloudflare。也可以[跳过检查直接部署](https://deploy.workers.cloudflare.com/?url=https://github.com/milo-dev-tools/featherprobe)。在 Cloudflare 连接 GitHub，选择未占用的项目名，建议勾选「创建专用 Git 存储库」。
2. 用密码管理器生成两串不同的 64 位随机字母和数字，分别填入 `SESSION_SECRET` 和 `SETUP_TOKEN`，保存安装码后点击部署。
3. 打开部署生成的 HTTPS 地址，输入 `SETUP_TOKEN`，设置管理员密码，阅读并勾选同意[软件许可协议 1.0](LICENSE)后保存。首次设置完成后可移除安装码，保留 `SESSION_SECRET`。

**部署页面没提示填写密钥？** 新站请在 Worker 的 **Settings → Variables and Secrets** 中[补齐两项运行时密钥](docs/cloudflare-github.md#快速部署)，保存并部署后回到面板，点击「重新检查配置」。**Builds** 中的密钥仅供构建使用。

已有 GitHub 仓库可[直接连接 Workers](docs/cloudflare-github.md#直接连接仓库)。之后向自己仓库的生产分支推送即可更新面板。已有站点请先[核对原有配置](docs/cloudflare-github.md#已有站点如何更新)。

**方式二　在本机使用 Wrangler 部署**

准备一个 Cloudflare 账号。按[本地体验](#不装-agent能先试用吗)中的代码块安装依赖，留在 `featherprobe/server` 目录。已完成这一步的用户可直接继续。

以下步骤用于**首次部署**。确认账号中没有要保留的同名 Worker（默认 `featherprobe`）。分别运行两次 `openssl rand -hex 32` 生成两个不同的随机值，按提示将第一个填入 `SESSION_SECRET`，第二个填入 `SETUP_TOKEN`。

```bash
npx wrangler login
npx wrangler secret put SESSION_SECRET
npx wrangler secret put SETUP_TOKEN
npm run deploy
```

打开部署输出的 HTTPS 地址，输入安装码 `SETUP_TOKEN`，设置 15 至 128 个字符的管理员密码，阅读并勾选同意[软件许可协议 1.0](LICENSE)后保存。建议同时绑定验证器。首次设置完成后可移除安装码。已有站点请按[原配置升级](docs/operations.md#更新面板)，保留原有密钥。

### 添加服务器

1. 准备一台使用 systemd 的 Linux VPS（x86_64 或 ARM64），确认能使用 `sudo` 执行安装命令，已安装 `bash`、`curl` 和 `sha256sum`，能访问 GitHub Releases 和面板。
2. 在面板点「添加服务器」，填写名称，按需选择[插件管理权限](#只做监控需要给面板哪些权限)，再点「创建并生成安装命令」。**命令包含只显示一次的节点令牌，请勿转发或截图。**
3. 在目标 VPS 执行命令。安装命令先校验脚本，脚本再校验对应架构的 Agent 并启动服务。回到面板，确认节点显示「在线」且指标持续刷新。

如果没有上线，在 VPS 执行 `sudo systemctl status featherprobe-agent.service`，再对照[安装排查与离线安装](docs/operations.md#安装与排查)检查网络、配置和版本。

### 查看本期流量

服务器卡片显示本期上行与下行合计。点开「概览」可查看收发明细、统计起点和下次重置时间。在节点的续费设置填写购买日期后，每月按购买日重置，未填时按自然月统计。首期从首次有效采样开始。[流量统计口径](docs/operations.md#本期流量)

要和服务商对账，展开「近 7 天流量」，选择昨天、计费方向和实际单位。默认统计所有非回环网卡，按北京时间分日。在「统计设置」中可更改节点的结算时区。要单独统计一张网卡，请使用 Agent 0.17.0 或更高版本。[选网卡和核对账单](docs/operations.md#近-7-天流量)

## 如何升级或停用？

### 升级 Agent

登录 HTTPS 面板后，面板每 6 小时检查一次 GitHub 上的 [Agent 签名发布](docs/github-releases.md#agent-更新清单)。可在「设置 → 面板偏好 → 检查更新」查看可升级节点。更新由管理员手动执行。先结束该节点的终端和检测任务，在「服务器详情 → 设置」复制升级命令到 VPS 执行。升级会重启 Agent。重连后核对版本、上报间隔和插件清单。[手动升级与权限调整](docs/operations.md#更新-agent)

### 从测试版重新安装

从旧版 NodePulse 迁移到 FeatherProbe Agent 0.17.0 时，先在服务器详情的「验机与插件」查看旧插件清单，再进入该节点「设置 → 迁移旧版 Agent」复制命令。结束检测和终端会话后，在独立 SSH 或 VPS 控制台执行。迁移会停止旧服务，请勿使用面板自带终端。迁移沿用原节点和插件安装授权。旧插件文件保留，需从商店重新安装。详见[迁移说明](docs/operations.md)。

### 停止监控

临时停用可在 VPS 上执行 `sudo systemctl disable --now featherprobe-agent.service`，保留配置和历史记录。永久移除请进入「服务器详情 → 设置 → 移除与卸载」。选择「仅移除节点」会保留 VPS 文件。选择「彻底卸载」需单独验证，面板收到清理成功的回执后才删除节点。旧版 Agent 需在独立 SSH 中执行一次性命令。详见[卸载和旧节点清理](docs/operations.md#停用和移除节点)。

<a name="目录"></a>
<a name="插件商店"></a>
<a name="日志审计"></a>
<a name="本地开发"></a>
<a name="测试"></a>
<a name="架构与协议"></a>

## 更多文档

第一次安装请看[羽毛探针使用手册](docs/user-guide.md)。需要查看面板的资源消耗时，可对比 [Cloudflare 用量的自动授权和手动配置](docs/cloudflare-usage.md#连接自己的面板)。

| 任务 | 文档 |
| --- | --- |
| 管理节点 | [面板设置](server/README.md) · [Agent 运行与代理](agent/README.md#运行) · [安装、升级与卸载](docs/operations.md) · [分组与告警](docs/operations.md#日常监控与告警) |
| 验机与分享 | [插件商店](docs/plugin-store.md) · [一键验机](docs/plugin-checkup.md) · [验机摘要](docs/plugin-store.md#验机摘要) · [定时检测与通知](docs/plugin-automation.md) · [官方服务接入](docs/project-console.md) |
| 保护面板 | [登录与授权](docs/telegram-auth.md) · [日志审计](docs/audit.md) · [插件权限](docs/plugin-permissions.md) · [下载校验](docs/github-releases.md#下载校验) |
| 参与开发 | [目录、开发与测试](docs/development.md) · [架构与协议](docs/development.md#架构与协议) · [插件标准](docs/plugin-standard.md) · [社区插件投稿](docs/community-plugins.md) |
