# IP 质量（nodepulse-ipquality 0.1.0）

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

- `summary`：ScoreIP 分数（第一行）+ 两族分类对照结论。各源分类归一为
  住宅宽带/移动网络/机房云/企业/教育/政府/骨干/代理/网关后比对；
  一致时注明几源一致，不一致时如实写「分类分歧」并列出各方结论，不编造统一判定。
- 每源一行：分类标签（中文 + 原始类型）、分数（ipto 无分数为 null）、
  状态（ok <40 分、notice 40–69、risk ≥70、unavailable 未查到）、
  ASN/运营商/信号明细。
- 分数口径各家不同，只作对照，不要跨源平均。

## 权限与隐私

- 普通权限 `network.https`，只访问上表固定 HTTPS 域名，不跟随跳转，
  单请求超时 6 秒、响应体上限 64 KiB、整轮最多 10 个请求。
- **本机公网 IP 会发送给上述服务**用于查询，不发送其他数据。
- 报告包含本机公网 IP；**分享报告（截图/导出）会暴露节点 IP**，分享前请确认。
- 最小运行间隔 300 秒，结果缓存 300 秒，避免打爆免费接口额度
  （如 IP99 免费 500 次/天）。

## 限制

- 出口经代理/NAT 时，测到的是代理或 NAT 出口的质量，不是网卡地址。
- 第三方免费接口的分类与分数是其自身口径，可能与 ScoreIP 不一致，
  分歧本身就是信息；重要判定以 ScoreIP 正式 API（含住宅代理审查）为准。
- 无 IPv6 出口的机器 IPv6 行全部 `unavailable`，属正常。
