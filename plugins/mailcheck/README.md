# 邮件可用性 0.1.0

检查从节点发起 SMTP 连接时卡在哪一步。需要配套面板和 Agent 0.13.0 开发版。本地开发中，尚未发布。

在节点的插件页打开「邮件可用性」，默认仅检测 IPv4 的 SMTP 出站。可以改成 IPv6、双栈，或只运行反向 DNS、一般信誉。在[一键验机](../../docs/plugin-checkup.md)中需手动勾选，所有预设均不包含本项。

## 如何读报告

| 服务 | 建连后做什么 | 能确认什么 |
| --- | --- | --- |
| [Microsoft 365](https://learn.microsoft.com/Exchange/mail-flow-best-practices/how-to-set-up-a-multifunction-device-or-application-to-send-email-using-microsoft-365-or-office-365) 的 smtp.office365.com，25、587 | 直接读取初始响应 | 对该服务和端口的 TCP 建连及欢迎响应。未测试 STARTTLS |
| [Gmail](https://developers.google.com/workspace/gmail/imap/imap-smtp) 的 smtp.gmail.com，465 | 先校验隐式 TLS 证书和域名，再读取初始响应 | TCP 建连、TLS 和欢迎响应分别展示 |

- TCP 耗时只计建连。超时或拒绝连接只描述这次连接。假如 25 超时、587 收到 220，可以先检查节点的出站防火墙和服务商的 25 端口政策。单次检测不能确定谁在拦截。
- 按 [SMTP 初始响应规则](https://www.rfc-editor.org/rfc/rfc5321.html#section-3.1)，220 表示服务就绪。4xx 为临时拒绝，5xx 为拒绝。已建连但无完整响应时保留 TCP 耗时。465 握手失败时不会转为明文重试。
- 不发送任何 SMTP 命令，不登录、不发信、不验证收件人。未测试邮件接收、其他 MX、账号权限、域名发信认证、垃圾邮件过滤或实际送达。25、587 的明文响应无法验证对端身份。

## 可选查询

只选 SMTP 时不会查询出口 IP。勾选下列任一项后，先通过 [ipify](https://www.ipify.org/) 获取当前地址族的公网出口。IPv4 用 api.ipify.org，IPv6 用 api6.ipify.org。同族只查询一次，失败时两项共用失败原因。分流、多出口或 NAT 环境中，HTTPS 看到的地址可能与 SMTP 出口不同。

- **反向 DNS**。通过 [Google Public DNS](https://developers.google.com/speed/public-dns/docs/doh/json) 查询 PTR。得到一个合法域名时，再查一次 A 或 AAAA，检查结果中是否包含原出口 IP。只查询 DNS，不连接该域名。区分无 PTR、回指不一致、多条 PTR 和查询失败。前两种情况可向 IP 提供商核对 PTR，并请域名管理员检查正向记录。参见 [Google 发件人指南](https://support.google.com/a/answer/81126?hl=en)。
- **一般信誉**。向 [ipto](https://ipto.to/docs) 查询同一出口，核对返回 IP 后读取通用黑名单和滥用标记。仅采纳布尔证据，任一滥用标记为真即视为命中。缺失的字段显示未知。保守处理 IPv6 的否定标记，显示未知。数据源失败、返回其他 IP 或触发限流时单独提示。未查询邮件专项黑名单，未命中也不能保证投递成功。

## 权限与隐私

- 仅限审核的官方插件使用 `network.https` 和 `network.smtp`。普通沙箱运行，无需 ICMP、特权代测、密钥或邮箱。固定目标由签名程序限制，拒绝自填地址、端口、非公网解析、代理和重定向。
- 每个地址族最多 3 次 SMTP 连接和 4 次 HTTPS 查询。每个 SMTP 目标预算 4 秒，HTTPS 解析后的请求最多 4 秒。插件串行执行，软时限 50 秒，系统解析可能额外耗时。Agent 硬时限 60 秒，内存 32 MiB，标准输出 16 KiB。缓存与最短启动间隔均为 5 分钟。
- 实际检测时所选服务可见出口 IP。Google 公共 DNS 可见反查名及需要正查的域名，ipto 收到待查询 IP。报告使用固定目标代号，不返回 IP、PTR 域名、欢迎语原文、上游正文或凭据。仅允许手动运行、登录后查看和下载单项 JSON。无定时检测、自动通知或公开分享，验机脱敏文件不含本项。

## 本地复验

在仓库根目录执行。测试使用模拟数据，浏览器用例需要 Chrome 和 playwright-core。预览不连接真实节点或邮件服务。

```sh
cargo test --locked --manifest-path plugins/mailcheck/Cargo.toml
python3 docs/plugin-v1.1/check.py --draft plugins/mailcheck/plugin.draft.json --report plugins/mailcheck/report.example.json
npm --prefix server run test:mailcheck
npm --prefix server run test:checkup
npm --prefix server run preview:mailcheck
```

打开[本地模拟面板](http://127.0.0.1:8813/)。预置历史报告展示双栈、三项全选的情况，点击「开始检测」按左侧当前选择生成模拟结果。

实际插件命令为 `featherprobe-mailcheck --json [--checks smtp,dns,reputation] [--ip 4|6|both]`。执行会访问所选服务。检查项任选非空子集，不得重复，结果按传入顺序输出。仅需核对选项时使用 `--help` 或 `--list`，均不联网。参见[参数与报告约束](../../docs/plugin-standard.md#77-邮件可用性)、[示例报告](report.example.json)和[服务端校验](../../server/src/mailcheck.js)。
