# IP 质量（featherprobe-ipquality 0.1.0）

探测**本机出口 IP** 的质量，不需要、也不接受输入 IP。IPv4 与 IPv6 出口分别探测，
报告固定 11 行：汇总、两族出口地址，以及每族四个数据源的结果。

## 数据源（固定顺序，ScoreIP 第一）

| 顺序 | 服务 | 请求 | 返回 |
|---|---|---|---|
| 1 | ScoreIP | `GET https://www.scoreip.net/api/score`（按地址族分别请求） | 本机 IP、风险分、等级、ASN、运营商、ASN 分类 |
| 2 | IP99 | `GET https://ip99.com/v1/ip/{本机IP}` | risk 分数/等级/信号、usage_type 分类 |
| 3 | FFraud | `GET https://api.ffraud.com/public/ip/{本机IP}` | fraud_score、connection_type、hosting/住宅代理信号 |
| 4 | ipto | `GET https://ipto.to/v1/ip/{本机IP}` | asn_type 分类、ASN、运营商、国家 |

ScoreIP 不可用时，用 `api.ipify.org` / `api6.ipify.org` 取得本机 IP 再查其余三家，
ScoreIP 行如实标 `unavailable`。单源失败（超时、HTTP 错误、响应异常）只标该行
`unavailable`，不拖垮整份报告；某地址族无出口时该族全部标 `unavailable`。

## 报告怎么读

**IP 质量综合评估**对应原始报告的 `summary` 行。其中 `rank` 固定为 0，仅用于占位，`value` 才是风险分。综合评估优先使用 ScoreIP 的 IPv4 分数，缺失时取 IPv6 分数。各来源的评分口径不同，单独列出供对照，不取平均。

插件按下表从上到下判断，取首个符合的状态。

| 综合状态 | 触发条件 |
| --- | --- |
| 暂无数据 `unavailable` | 未取得任何出口 IP，或两种地址族的所有质量查询均不可用 |
| 高风险 `risk` | ScoreIP 分数 ≥ 70 |
| 需要关注 `notice` | ScoreIP 分数 ≥ 40 且 < 70，或同一地址族的多个来源对出口分类有分歧，或已取得查询结果但缺少 ScoreIP 分数 |
| 正常 `ok` | ScoreIP 分数 < 40，且未发现分类分歧 |

[样例报告](report.example.json)中 IPv4 得分为 35，但有的来源将 IPv6 出口归为机房/云，有的归为住宅宽带，因此综合状态为「需要关注」。如果各来源对同一出口的分类一致，IPv4 与 IPv6 之间的分类差异不会触发该提示。

## 权限与隐私

- 普通权限 `network.https`，只访问上表固定 HTTPS 域名，不跟随跳转，
  单请求超时 6 秒、响应体上限 64 KiB、整轮最多 10 个请求。
- **本机公网 IP 会发送给上述服务**用于查询，不发送其他数据。
- 私有报告和原始 JSON 包含本机公网 IP。分享页默认隐藏 `label` 和 `detail`，仅根据可见字段解释结论。**允许公开文本或直接发送原始报告、截图可能暴露节点 IP。**
- 最小运行间隔 300 秒，结果缓存 300 秒，避免打爆免费接口额度
  （如 IP99 免费 500 次/天）。

## 限制

- 出口经代理/NAT 时，测到的是代理或 NAT 出口的质量，不是网卡地址。
- 第三方免费接口的分类与分数是其自身口径，可能与 ScoreIP 不一致，
  分歧本身就是信息；重要判定以 ScoreIP 正式 API（含住宅代理审查）为准。
- 无 IPv6 出口的机器 IPv6 行全部 `unavailable`，属正常。
