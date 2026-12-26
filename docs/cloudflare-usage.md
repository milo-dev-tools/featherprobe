# Cloudflare 用量配置手册

**想看 VPS 的上传、下载和本期流量？** 打开「服务器」，选择一台主机并查看「概览」。本页介绍如何查看面板在 Cloudflare 消耗的请求数、计算时长和存储量。即使跳过，服务器监控、告警和终端仍可使用。[返回使用手册](user-guide.md)

## 连接自己的面板

登录后打开「设置 → CF 用量」。先确认这是你自己管理的面板。**不要在公开体验站、共享管理员口令的面板或他人管理的面板上接入个人账号。**

| 怎么选 | [自动配置](#自动配置) | [手动配置](#手动配置) |
| --- | --- | --- |
| 适合谁 | 看到「连接 Cloudflare」，希望由面板识别资源的管理员 | 想少授予权限，或没有自动连接入口的管理员 |
| 你要做什么 | 在 Cloudflare 选择一个账号并授权，必要时选一次 Worker | 在自己的 Worker 填入三项资源信息和一个只读令牌 |
| 读取权限 | 账号分析、账号设置和 Workers 元数据，可持续访问 | 仅账号分析，可自行设置令牌有效期 |
| 凭据保存位置 | 当前面板的 Hub，加密保存 | 当前 Worker 的 Secret |
| 如何停止 | 在面板断开，必要时到 Cloudflare 撤销 | 在 Cloudflare 撤销专用令牌，移除 Worker 配置 |

两种方式都能显示「本站」和「账号合计」。**账号合计包含同一账号下其他项目的用量。** 若不希望共享这些统计，可跳过接入，直接查看 [Cloudflare 官方账单](https://dash.cloudflare.com/?to=/:account/billing)。

<a name="一键连接私有试点"></a>

## 自动配置

自建面板可使用官方公开应用 **FeatherProbe Usage Connect**，无需自行注册客户端。使用自己的 HTTPS 域名或正式的 `workers.dev` 地址，确保 Worker 的 `SESSION_SECRET` 为至少 32 个字符的随机密钥。默认未连接，打开设置或查看说明不会发起授权。[查看官方应用与隐私说明](https://console.featherprobe.com/cloudflare)

不希望通过官方回调时，可选[手动配置](#手动配置)或[自行注册私有应用](#自行注册私有应用)。只需要手动入口的部署者，可先断开已有连接，再设置 Worker 文本变量 `CF_USAGE_OAUTH` 为 `off`。隐藏入口不等于撤销 Cloudflare 授权。

### 授权前请先了解

> 你将允许**当前面板**持续读取所选 Cloudflare 账号的用量，并查找面板对应的 Worker 和 Hub。权限可能涉及同一账号的其他项目、账号资源和成员信息。能登录此面板的管理员可以看到用量汇总。
>
> 面板会加密保存访问令牌和刷新令牌（如有），并在查看用量时按需续期。关闭页面或退出登录不会撤销授权。你可以拒绝、改用手动配置或随时断开，基础监控不受影响。

**谁处理这些数据？**

- **自建面板使用官方公开应用**时，浏览器在新窗口打开 `console.featherprobe.com`。官方页面在浏览器里临时处理面板域名、随机校验值和 PKCE 挑战值，供你核对授权对象。面板域名不写入官方授权链接。官方回调收到一次性授权码和随机校验值，网络服务可见来源 IP。回调代码不持久化授权码。令牌由你自己的面板直接向 Cloudflare 换取，访问令牌、刷新令牌及 PKCE 校验密钥不经官方后台。控制面板 Worker 的人也控制令牌的使用环境。
- **自己部署的私有客户端**直接回到你配置的面板域名。面板向 Cloudflare 换取令牌并查询用量，这条授权链路不经过 FeatherProbe 官方后台。
- **官方演示站**由 FeatherProbe 运营。官方回调服务会接收到一次性授权码和随机校验值，网络请求也会携带来源 IP。当前回调代码只转交授权结果，不持久化授权码。令牌由演示站保存，演示站的运营方控制其运行环境。请勿把演示站当作自己的私有部署。
- **只读仍有范围**。当前用量功能不请求部署、修改或删除资源的权限，不要求在面板填写 Cloudflare 密码或全局 API 密钥。只读权限本身可能允许读取比页面实际展示更多的信息。

| Cloudflare 授权页上的名称 | 用途和范围 |
| --- | --- |
| Account Analytics Read | 查询本站与账号整体的分析数据，包括请求量和存储统计 |
| Account Settings Read | 列出已授权账号供匹配。权限范围也可能涉及账号资源及成员信息 |
| Workers Metadata Read-Only | 查找 Worker 和 Durable Object 命名空间，可能看到其他项目的资源名称和标识 |
| 持续访问（`offline_access`） | 允许使用刷新令牌续期。它不授予资源写权限 |

权限定义见 [Cloudflare 权限表](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)和[命名空间查询要求](https://developers.cloudflare.com/api/durable-objects/namespaces/methods/list/)。

### 连接步骤

1. 在「设置 → CF 用量」点 **连接 Cloudflare**。核对提示中的面板域名、三项只读权限、凭据保存位置及持续访问说明。你可以暂不连接、改为手动配置，或点击「同意并前往授权」。
2. 使用公开应用时，新窗口会在 `https://console.featherprobe.com` 再次显示接收授权的完整域名。仅当它与你自己的面板完全一致时，点「前往 Cloudflare 授权」。不要打开别人发来的授权链接或转发回调地址。
3. 检查地址是否在 `https://dash.cloudflare.com/` 下，公开应用名应是 **FeatherProbe Usage Connect**。自建私有客户端应与部署者注册的名称相符。演示站单独使用私有应用 `FeatherProbe Usage`。只勾选面板所在账号，不选「全部账号」。如果看到写入、编辑或管理权限，请取消。
4. 在 Cloudflare 点 **Authorize（授权）**，保持当前标签页打开。返回后若出现多个候选，选择部署当前面板的 Worker，点「确认连接」。授权和选择实例各有 10 分钟有效期。
5. 检查 Worker 名称，再对照[连接成功后看什么](#连接成功后看什么)核验。原窗口可点「检查连接」。要退出选择流程，可点「取消」。

<a name="手动连接自己的面板"></a>

## 手动配置

这种方式不经过官方 OAuth 回调。令牌由你在自己的 Cloudflare 账号创建和管理，只需一项读取权限。**不需要把令牌发给官方、填进面板网页或交给 VPS 上的 Agent。**

### 第一步　找出三个资源信息

在 Cloudflare 选择部署面板的账号。Worker 是运行面板的服务，Hub 是面板保存节点和历史数据的 Durable Object。

| 变量名 | 从哪里找 | 怎么核对 |
| --- | --- | --- |
| `CF_ACCOUNT_ID` | 打开[账号主页](https://dash.cloudflare.com/)，复制部署面板的 Account ID | 32 位十六进制字符。不要填网站的 Zone ID |
| `CF_WORKER_NAME` | Workers & Pages → 打开面板 Worker，复制服务名 | 例如 `my-monitor`，不含 `https://` 或域名后缀 |
| `CF_HUB_NAMESPACE_ID` | 查看该 Worker 的 `HUB` 绑定，在 Durable Objects 中找到所属 Worker 相同、类名为 `Hub` 的命名空间，复制 Namespace ID | 32 位十六进制字符。绑定名 `HUB`、类名 `Hub` 和单个对象 ID 都不能填在这里 |

找不到账号 ID 时可查看[官方定位步骤](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/)。若控制台不显示命名空间 ID，已安装并登录 Cloudflare **cf CLI** 的部署者可用 `cf durable-objects namespaces list` [列出命名空间](https://developers.cloudflare.com/api/durable-objects/namespaces/methods/list/)，找到 `script` 等于面板 Worker 名且 `class` 为 `Hub` 的记录，复制 `id`。使用已有部署身份查询即可，下一步的分析令牌不需要这项权限。

### 第二步　创建专用只读令牌

1. 在 [Cloudflare API Tokens](https://dash.cloudflare.com/profile/api-tokens) 选择创建自定义令牌，名称可写 `FeatherProbe Usage · my-monitor`。
2. 权限只选 **Account → Account Analytics → Read**。在账号资源中只包含面板所在的单个账号。可以设置到期日，并记下换新时间。
3. 核对摘要并创建。复制令牌原文，下一步直接粘贴进 Secret，不要添加 `Bearer` 前缀。若意外泄露，立即撤销并重新创建。[分析令牌官方说明](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/)

### 第三步　保存到自己的 Worker

打开 **Workers & Pages → 面板 Worker → Settings → Variables and Secrets**。选择面板实际使用的环境，添加四项配置并保存部署。已有同名变量时先核对其用途。

| 名称 | 类型 | 值 |
| --- | --- | --- |
| `CF_ACCOUNT_ID` | Text | 第一步的账号 ID |
| `CF_WORKER_NAME` | Text | 第一步的 Worker 名 |
| `CF_HUB_NAMESPACE_ID` | Text | 第一步的命名空间 ID |
| `CF_ANALYTICS_TOKEN` | **Secret** | 第二步创建的只读令牌 |

部署后重新打开「设置 → CF 用量」。密钥请按 [Worker Secret](https://developers.cloudflare.com/workers/configuration/secrets/) 保存，不要写入仓库、截图、工单或命令行参数。以后重新部署时保留这四项配置。

<details>
<summary>已用 Wrangler 管理面板？可在终端配置</summary>

仅适用于已经使用 `server/wrangler.toml` 的默认环境。确认当前账号和代码版本，先在本机设置上表的三个非密钥环境变量，再进入 `server/` 运行。令牌只在 Wrangler 交互提示中输入。

```sh
: "${CF_WORKER_NAME:?}" "${CF_ACCOUNT_ID:?}" "${CF_HUB_NAMESPACE_ID:?}"
npx wrangler secret put CF_ANALYTICS_TOKEN --name "$CF_WORKER_NAME"
npx wrangler deploy --name "$CF_WORKER_NAME" --keep-vars \
  --var "CF_ACCOUNT_ID:$CF_ACCOUNT_ID" \
  --var "CF_WORKER_NAME:$CF_WORKER_NAME" \
  --var "CF_HUB_NAMESPACE_ID:$CF_HUB_NAMESPACE_ID"
```

若用 GitHub 自动部署、独立配置文件或命名环境，请沿用原有部署方式、资源绑定和环境。上面的 `deploy` 会重新发布本地代码。

</details>

## 连接成功后看什么

- **看 Worker 名和时间**。页面应显示当前 Worker 名、日期和 UTC 时间。可切换「今天」「昨天」。若刚部署还没数据，等待几分钟再刷新。
- **对比两列**。例如「本站」有 2,000 次请求，「账号合计」有 8,000 次，则本站已包含在 8,000 次中。两列不要相加。
- **分清用量和账单**。面板百分比按免费版参考额度计算，付费账号也使用同一参考值。每日统计以 UTC 00:00 为界，即北京时间 08:00。存储是容量，未采样显示「—」。实际费用请核对[官方账单](https://dash.cloudflare.com/?to=/:account/billing)。

## 如何撤销或切换

| 想做什么 | 操作 |
| --- | --- |
| 断开自动配置 | 在「设置 → CF 用量」点「断开连接」并确认。面板清除本地凭据和用量缓存，同时尝试撤销令牌。若撤销未确认或面板已无法访问，请到 [Cloudflare 已授权应用](https://dash.cloudflare.com/?to=/profile/access-management/authorization) 找到对应应用，点「Revoke」 |
| 停用手动配置 | 在 Cloudflare 撤销这枚专用 API 令牌，并从目标 Worker 移除 `CF_ANALYTICS_TOKEN` 和不再需要的三项文本变量。单独删除 Worker 密钥不会让令牌失效 |
| 自动改手动 | 先断开 OAuth，再配置四项变量。手动配置完整时优先使用手动方式，原 OAuth 授权不会因此自动撤销 |
| 手动改自动 | 先确认面板支持 OAuth。撤销手动令牌并移除密钥，再检查剩余三个文本变量。保留的值会约束自动匹配 |

在 Cloudflare 直接撤销后，先前缓存的用量可能仍短暂显示。重新授权或更换 `SESSION_SECRET` 前，请检查并清理旧授权。[授权管理说明](https://developers.cloudflare.com/fundamentals/oauth/authorizing-an-application/)

## 常见问题

| 现象 | 处理方法 |
| --- | --- |
| 没有「连接 Cloudflare」 | 检查当前站点是否启用了 OAuth，是否已配置完整的手动变量，以及是否通过指定的 HTTPS 域名访问。自建站点可直接用手动方式 |
| 窗口打不开或未能核对面板 | 仅对自己的面板允许弹窗，保持新标签页打开并允许会话存储。不要把回调复制到另一个浏览器。公共回调要求使用标准 HTTPS 域名，IP、localhost 和自定义端口请使用手动配置 |
| 授权页没有目标账号 | 确认登录的 Cloudflare 账号和组织的[公开 OAuth 应用访问策略](https://developers.cloudflare.com/fundamentals/oauth/authorizing-an-application/)。私有应用仅限所属账号成员。不要改选其他账号 |
| 授权过期或在等待选择 | 回到发起授权的浏览器。如果已超过 10 分钟，请重新发起连接 |
| 找不到 Hub 或本站持续为零 | 核对面板的部署环境、Worker 名和 Hub 命名空间。若其他项目有用量，「账号合计」仍可能有数字 |
| 提示没有权限 | 自动方式核对三项读取权限。手动方式检查令牌有效期和资源范围，无需添加写权限 |
| 想让别人看演示 | 使用模拟数据或独立测试账号。不要共享已接入真实账号的管理员会话 |

## 自行注册私有应用

仅供希望自建 OAuth 的部署者使用。在 Cloudflare [创建客户端](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/)，保持 **Private**，选择 Authorization Code、Refresh Token、响应类型 Code 和 None（PKCE）。勾选上文的三项只读权限。

以 `panel.example.com` 为例，回调填写 `https://panel.example.com/api/settings/usage/oauth/return`。在面板 Worker 设置文本变量 `CF_USAGE_CLIENT_ID` 为本应用的客户端 ID，`CF_USAGE_ORIGIN` 为 `https://panel.example.com`，不带路径或尾斜杠。用你自己的域名替换示例。不要在这里填写客户端密钥。

## 数据来源与限制

只在已登录管理员查看用量时请求 [GraphQL Analytics](https://developers.cloudflare.com/analytics/graphql-api/)。当天视图打开期间每 3 分钟刷新一次，Hub 合并并发查询并缓存当天和昨天的汇总。失败后 30 秒可重试，同一统计日存在历史结果时会标注为旧数据。未采样的存储值显示为「—」。统计可能有延迟或抽样误差，免费版参考值不代表已检测账号套餐。

| 资源 | 免费版参考额度 | 计算方法 |
| --- | --- | --- |
| Workers 请求 | 100,000 次/天 | 按脚本筛选 `workersInvocationsAdaptive` |
| DO 请求 | 100,000 次/天 | 按脚本和命名空间筛选调用。HTTP、闹钟等逐次计入，休眠 WebSocket 事件与普通入站消息合计按 20 比 1 估算。连接控制事件也可能混入 |
| DO 时长 | 13,000 GB·s/天 | 使用 `durableObjectsPeriodicGroups.sum.duration`，该值已按内存加权 |
| SQLite 读写 | 读取 5,000,000 行/天，写入 100,000 行/天 | 使用 DO 的 `rowsRead` 和 `rowsWritten`。包含历史、清理、索引、告警等操作 |
| SQLite 存储 | 5 GB 总容量 | 当日每个命名空间的最高采样值。账号合计为峰值之和，可能高于同时占用量。达到 1,000 个分组时隐藏可能截断的合计 |

单台全天在线每 2 秒上报约 43,200 条指标消息，折合约 2,160 次 DO 请求。每 5 秒约 17,280 条，折合约 864 次。连接建立、其他请求、时长和 SQLite 另计。共享 Hub 在可休眠的空闲状态下已经停止时长计费，无须等到实例实际[休眠](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)。估算节点容量时，还要看账号其他服务和告警、终端、插件消耗的额度。

参考 [Workers 定价](https://developers.cloudflare.com/workers/platform/pricing/)、[Durable Objects 定价](https://developers.cloudflare.com/durable-objects/platform/pricing/) 和 [Cloudflare 计费用量说明](https://developers.cloudflare.com/billing/manage/billable-usage/)。


## 免费版用量回放

以独立账号上的 **20–30 台常规监控节点** 为容量目标。实测 30 台健康节点的日指标写入从 99,384 行降到 **56,184 行**，减少 43.5%。按每日 10 万行估算，还剩 43,816 行供其他功能及同账号项目使用。这里统计的是本地回放，未测量线上账单。

在 `server/` 运行 `npm run test:budget` 可复查下表。[回放脚本](../server/tests/metric-budget.mjs) 使用本地 Cloudflare workerd（本次版本 2026-12-16）及实际 Hub 指标处理逻辑。预置 7 天历史索引、待清理的上一小时及跨日的最后一组样本，然后按各场景的上报频率模拟完整 UTC 日。读写取自 SQLite 游标，包含索引、归档、告警检查和每小时的清理。

| 24 小时场景 | 指标消息 | 仅指标折算 DO 请求 | SQLite 读行 | SQLite 写行 |
| --- | ---: | ---: | ---: | ---: |
| 30 台固定 5 秒，每个历史点单独写入 | 518,400 | 25,920 | 101,575 | 99,384 |
| 20 台无人查看 | 57,600 | 2,880 | 38,925 | 37,464 |
| 30 台无人查看 | 86,400 | 4,320 | 58,375 | 56,184 |
| 30 台无人查看，每轮清空指标内存缓存 | 86,400 | 4,320 | 103,014 | 56,184 |
| 30 台全天查看总览 | 518,400 | 25,920 | 62,724 | 56,184 |
| 1 台全天查看详情，另外 29 台总览 | 544,320 | 27,216 | 62,869 | 56,184 |
| 1 台 CPU 全天 96%，另外 29 台空闲 | 100,800 | 5,040 | 185,099 | 57,627 |

所有场景逐台检查了 24 小时的 **2,880 个历史点**，总览有 1,440 个分钟点，每分钟包含全部节点。总览和详情场景分别计入一次对应的历史读取。持续告警场景使用 85% 阈值，未开启外部通知。清空缓存仅模拟指标相关状态的丢失，未计入重建整个 Hub 的成本。

根据 [Cloudflare 计费规则](https://developers.cloudflare.com/durable-objects/platform/pricing/)，入站 WebSocket 消息按 20 比 1 折算，协议层 Ping 免费。若将每台每 30 秒一次的文本延迟探测也计入，30 台无人查看时约为 **8,640 次 DO 请求/天**。实际还要算握手、浏览器、API、闹钟、插件、终端数据、重连和其他账号流量。这个测试不衡量 Workers HTTP 请求、DO 执行时长或账号存储峰值。

### 采样、告警和断线

- 默认每 5 秒本机采样，健康节点无人查看时每 30 秒发送一次。已登录的可见面板按基础间隔接收数据，默认 5 秒。详情、终端和运行中的诊断只加速目标节点到 2 秒。管理员设置了更快的基础间隔时保留更快采样。后台和暂停刷新的面板不计入观看人数。
- CPU、内存或磁盘超过面板阈值时，Agent 立即发送本次采样。超限期间每次采样都发送，恢复的第一帧也立即发送。首个告警、新峰值和恢复立即入库，持续超限时其他更新最多每分钟保存一次。已连接的浏览器继续接收实时值，通知仍按原有规则逐帧检查冷却时间。短时超限可在告警记录中查看，即使没有落在历史曲线的采样点上。两次本地采样之间发生并结束的尖峰仍可能无法捕获。
- 连接保活独立运行。Hub 在连接断开后立即通知面板，离线告警默认保留 60 秒宽限期。网络中断到 WebSocket 断开的耗时取决于网络和运行时。断线空白不会用估算值填充。

### 额度变化的原因

- 公开面板由 [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/) 直接响应。在本地逐个请求首页及其 38 个脚本、样式和图标链接，Worker 调用从 39 次降至 0 次。这个测试不包括动态 API、登录或 WebSocket。分享页仍由 Worker 设置隐私响应头，安装包由 GitHub Releases 直接分发。
- 以 Hub 接收时间为准，历史目标间隔 30 秒。每个 UTC 10 分钟时段的首点直接写入，后续相邻两点合并一次更新。样本按固定顺序紧凑存储，不对数值取平均。跨时段时在同一事务中归档上一组并写入新组首点。旧版单点记录继续可读，随 7 天保留期自然清理。
- 每台最多有一个普通历史点暂存在 [WebSocket 连接附件](https://developers.cloudflare.com/durable-objects/api/hibernatable-websockets-api/)，休眠后仍可读取。快照和历史查询会合并这个点，关闭、报错和连接替换时补写。如果运行时强制重置同时丢失连接且没有执行回调，该点可能丢失。告警事件独立写入。
- 总览缓存 5 分钟，重新加载时复用完整分钟，重算窗口两端。服务端合并写入对旧 Agent 同样有效。按需上报需要双方支持 `adaptive_metrics_v1`，未协商时仍按原基础间隔发送。

### 上线观察

1. 在「设置 → CF 用量」记录本站和全账号完整 UTC 日。先比较 20 台的空闲、查看和告警场景，再增加到 30 台。核对每一项额度，尤其是写入和 DO 请求。升级前的旧记录会在保留期内逐步清理，首周需额外留量。
2. 多台节点频繁越过阈值、反复断线、密集终端输出、大量插件任务或高访问量的公开页都可能增加用量。不要将健康节点的回放结果视为所有负载的容量承诺。
3. [免费额度](https://developers.cloudflare.com/durable-objects/platform/pricing/) 每天 UTC 00:00 重置。某项额度用尽可能导致请求失败，尤其是 SQLite 读写超限后，整个账号的 SQLite Durable Objects 可能无法启动。实际用量以 Cloudflare 数据为准。

在 `server/` 执行 `npm run test:usage` 和 `npm run test:interval` 可复查采样边界、旧数据、冷启动、跨时段归档、故障回滚、过期清理和告警恢复。
