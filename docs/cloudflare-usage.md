# Cloudflare 用量

在「设置 → CF 用量」切换今天和昨天。统计日按 UTC 划分。本站列只包含当前 Worker 和它的 Hub，账号合计包含本站及同账号其他项目。页面展示分析数据和免费额度的参考比例，不会读取发票、支付资料或变更套餐。要核对本期计费用量，请在[官方账单](https://dash.cloudflare.com/?to=/:account/billing)中选择 **Billable Usage**。

## 连接自己的面板

1. 确认部署的 Worker 名称、所属账号 ID 以及该 Worker 的 Hub 绑定对应的 Durable Object 命名空间 ID。在 Workers 的「设置 → 绑定」中打开 Hub，可查看命名空间。不要用单个 Object 实例 ID 代替命名空间 ID。
2. 在 Cloudflare 的 [API 令牌](https://dash.cloudflare.com/profile/api-tokens) 创建自定义令牌。只选 **Account → Account Analytics → Read**，资源指定为上一步的单个账号。无需 Workers 写入、账单读取、Zone 或用户权限。Cloudflare 在账号级授权，脚本和命名空间筛选由服务端执行。
3. 在 Worker 的「设置 → 变量和密钥」添加下表中的配置。令牌必须选择加密密钥，只粘贴一次，不添加 `Bearer` 前缀。也可在 `server/` 中用下方命令部署。不要把令牌填入前端文件、命令行参数、版本库或 Agent 配置。

| 变量 | 类型 | 内容 |
| --- | --- | --- |
| `CF_ACCOUNT_ID` | 文本 | 账号 ID，32 位十六进制 |
| `CF_WORKER_NAME` | 文本 | 实际部署的脚本名 |
| `CF_HUB_NAMESPACE_ID` | 文本 | 绑定 Hub 的命名空间 ID，32 位十六进制 |
| `CF_ANALYTICS_TOKEN` | 密钥 | 当前账号的只读分析令牌 |

```sh
# 先将前三个非密钥环境变量设成当前部署的实际值
: "${CF_WORKER_NAME:?}" "${CF_ACCOUNT_ID:?}" "${CF_HUB_NAMESPACE_ID:?}"
npx wrangler secret put CF_ANALYTICS_TOKEN --name "$CF_WORKER_NAME"
npx wrangler deploy --name "$CF_WORKER_NAME" --keep-vars \
  --var "CF_ACCOUNT_ID:$CF_ACCOUNT_ID" \
  --var "CF_WORKER_NAME:$CF_WORKER_NAME" \
  --var "CF_HUB_NAMESPACE_ID:$CF_HUB_NAMESPACE_ID"
```

以上命令用于默认配置。使用命名环境时将两条命令中的 `--name "$CF_WORKER_NAME"` 都换成相应的 `--env` 参数，以保留该环境的 R2 等资源绑定。后续发布保留 `--keep-vars`，或在专用配置中维护三个文本变量。当前测试站使用 `npm run deploy:test`。令牌轮换时，先替换密钥并验证新数据，再撤销原令牌。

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
