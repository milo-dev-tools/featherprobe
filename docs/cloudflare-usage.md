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

单台全天在线每 2 秒上报约 43,200 条指标消息，折合约 2,160 次 DO 请求。每 5 秒约 17,280 条，折合约 864 次。连接建立、其他请求、时长和 SQLite 另计。连续 2 秒或 5 秒上报可能使共享 Hub 难以进入[休眠](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)。应同时看时长和写入量，不能只按消息数估算可接入节点数。

参考 [Workers 定价](https://developers.cloudflare.com/workers/platform/pricing/)、[Durable Objects 定价](https://developers.cloudflare.com/durable-objects/platform/pricing/) 和 [Cloudflare 计费用量说明](https://developers.cloudflare.com/billing/manage/billable-usage/)。
