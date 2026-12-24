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

在本地 Cloudflare workerd 1.20261216.1 上让模拟节点每 5 秒发送一次指标。先按 30 秒间隔填充 8 天采样记录，第 9 天按真实上报频率回放 24 小时。读取每条 SQL 游标的 `rowsRead` 和 `rowsWritten`，包括历史索引、每小时清理和告警检查。测试没有用户操作、阈值告警或断线。首次加载总览和详情单独计数。数字反映这组模拟负载，实际额度由整个账号共享。

| 场景 | 优化前 | 优化后 |
| --- | ---: | ---: |
| 10 台每日指标写入 | 115,224 行 | 33,144 行 |
| 10 台每日指标读取 | 778,104 行 | 33,864 行 |
| 10 台首次读取 24 小时总览 | 72,019 行 | 1,449 行 |
| 10 台总览缓存到期后再读一次，期间没有新上报 | 71,769 行 | 40 行 |
| 单台单独运行，每日指标写入 | 11,544 行 | 3,336 行 |
| 单台单独运行，每日指标读取 | 77,832 行 | 3,408 行 |

在这组 10 台节点的测试中，按天计算的指标写入占免费额度约 33.1%。单台改为 2 秒上报时，回放的常规读写量仍为 3,408 行和 3,336 行，入站消息数变为 5 秒上报的 2.5 倍。两种频率下，每帧继续推送给在线面板并判断阈值。每台的 24 小时详情仍返回 2,880 个采样点，总览返回 1,440 个分钟点。

### 额度变化的原因

- 公开面板由 [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/) 直接响应。在本地逐个请求首页及其 38 个脚本、样式和图标链接，Worker 调用从 39 次降至 0 次。这个测试不包括动态 API、登录或 WebSocket。分享页仍由 Worker 设置隐私响应头，安装包由 GitHub Releases 直接分发。
- 当前 10 分钟内，每个 30 秒历史样本立即与 `last_seen` 一起写入 SQLite。进入下一时段时，在一次同步事务中归档上一组并保存新样本。每组最多 20 个点，共用一条时间索引。查询只返回时间范围内的点，离线间隙不插值。
- 总览仍缓存 5 分钟，重新加载时复用完整分钟，重算窗口两端。Hub 休眠后从 SQLite 重建缓存。告警配置变更会立即清除旧配置缓存，健康节点不再逐帧查询三类告警。
- 旧版单点记录继续可读，随 7 天保留期逐步清理。升级无需批量重写历史。旧版服务端无法解读新样本组，回退服务端前应保留新格式读取逻辑。Agent 无需升级。

### 上线观察

1. 先在「设置 → CF 用量」记录本站和全账号完整 UTC 日的数据。上线后比较同等节点数和上报频率的完整日，再看旧记录自然过期后的一天。旧格式满 7 天时，单台升级首日模拟写入 6,070 行，过渡期的清理成本仍然存在。
2. 关注持续告警。模拟单台 CPU 全天固定 96%、每 5 秒上报、阈值 85%、未开启外部通知时，含告警共写入 20,619 行。故障期间的告警状态、实际值、峰值和恢复仍按原流程处理。不能按健康节点的平均值承诺最大节点数。
3. [免费额度](https://developers.cloudflare.com/durable-objects/platform/pricing/) 每天 UTC 00:00 重置。某项额度用尽可能导致请求失败，尤其是 SQLite 读写超限后，整个账号的 SQLite Durable Objects 可能无法启动。实际用量以 Cloudflare 数据为准。

在 `server/` 执行 `npm run test:usage` 和 `npm run test:interval` 可复查采样边界、旧数据、冷启动、跨时段归档、故障回滚、过期清理和告警恢复。
