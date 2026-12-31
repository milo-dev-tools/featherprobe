# FeatherProbe 日志审计

打开侧边栏「日志审计」可查看三类事件并管理登录设备。事件默认每页 25 条，按事件 ID 倒序。可筛选时间、节点、动作和结果。详情中的登录关联码可跨标签检索同一次管理员登录产生的操作。终端和插件任务另有独立关联码，便于串联受理、重连和结束事件。

## 如何解读

| 标签 | 记录内容 | 注意事项 |
| --- | --- | --- |
| 登录日志 | 口令、口令加动态码、Telegram 登录的成功、拒绝、失败、限流、取消和过期，以及主动退出 | 签发会话才算登录成功。输入动态码前的正常等待、二维码轮询均不计失败。Telegram 成功来源取领取会话的浏览器，和发起来源不一致时提示 |
| 操作日志 | 节点增删、改名、分组，[公开状态墙](user-guide.md#服务器森林)开关，默认或逐台上报间隔、Agent 确认，终端权限、通知渠道和阈值、两步验证、Telegram 绑定、查看完整 IP、插件管理、运行及报告分享与撤销 | 设置保存和 Agent 确认分别记录。插件受理和结果按任务关联，复用任务或缓存不重复计作新执行。删除节点后仍可查看当时的名称 |
| 终端审计 | 授权、打开请求、重新连接、断线、恢复、关闭、时长和原因 | 已受理和已登记说明 Hub 接受了请求或仍有会话记录。Agent 0.4.0 没有 PTY 创建成功回执。断网和退出面板不代表 shell 结束，时长以 Hub 记录为准 |

「仅移除节点」记录为 `server.delete`，表示面板已撤销节点凭据，VPS 上的文件仍会保留。「彻底卸载 Agent」记录为 `server.uninstall`，可按任务关联码查看验证方式、执行方式和结果。只有收到清理成功回执才会记为成功。超时表示结果未确认，请在 VPS 核对实际状态。审计日志不保存卸载命令和一次性凭据。已删除节点的本机离线清理不会向面板上报。

单用户版的操作者分为管理员、未登录和系统。多人共用管理口令时，登录关联码只能区分登录会话，无法证明实际操作人的身份。

## 登录设备和 Telegram 提醒

- 「登录设备」每行代表一次有效登录。同一浏览器共用 Cookie 的标签页属于同一登录，独立浏览器配置文件或重复登录可能有多行。登录有效期 7 天。在线表示有面板 WebSocket，离线会话在过期或被撤销前仍可使用。在线时展示当前时间，离线时展示最近一次记录的活动，写入间隔至少 60 秒。升级前缺失的信息会显示为未知。
- 「下线」和「下线其他设备」都需要新的动态码或绑定的 Telegram 私聊授权。当前登录始终保留，退出本机请用侧栏「退出登录」。撤销会使目标会话、授权及待处理确认失效，断开它的全部面板连接和终端订阅。离线设备重连时无法继续访问。Agent 中已启动的 shell 和任务可以继续运行，需要结束时请单独关闭终端或停用该节点的终端权限。
- 「Telegram 登录提醒」默认关闭。优先发给绑定的登录账号，未绑定时可复用已启用通知中的个人私聊。群组和频道不能接收登录提醒。切换 Bot 或接收人后，请核对并重新开启。发送失败写入操作日志，不阻塞登录。私聊通知本身不授予确认登录或终端操作的权限。
- 成功登录时检查新浏览器、新地区及 Telegram 扫码申请和领取来源变化。浏览器用独立的随机 `fp_device` Cookie 辅助识别，服务端只保留摘要，有效期 30 天，成功登录时续期。它不提供认证权限。浏览器族和操作系统、Cloudflare 提供的国家和地区也会与 30 天内的成功记录比较。首次建立基线一般不提醒，清除 Cookie、隐私模式、切换代理或升级后首次登录可能触发提醒。提醒只带时间、设备类型、地区和掩码 IP。

## 访问和保留

- 审计从部署后开始写入。迁移保留已有会话，旧会话缺失的登录方式不补猜。已存在的历史操作不回填。
- 账户登录后才可查询。列表、详情初始值和搜索仅使用掩码 IP。查看某条记录的完整 IP 须重新验证，不能复用终端授权。页面在 30 秒后、关闭详情或切到后台时隐藏明文，验证结果进入操作日志。
- 完整来源 IP 保留在 Hub SQLite，供经二次验证的单条查询使用。审计表不保存明文 Cookie、授权票据、令牌、动态码、原始 User-Agent、插件原始参数与报告、终端输入输出。硬件测评的 `plugin.benchmark_confirm` 事件另记选中的固定项目、每项秒数和写盘 MiB 数，`plugin.run` 记录执行结果。请勿在节点名、分组名中填写密钥。
- 最近 30 天可查，过期后由共享 DO 闹钟分批删除，每批最多 500 条。搜索窗口和日期以浏览器本地时间为准，数据库统一存毫秒时间戳。普通面板没有删除或修改日志的接口。拥有 Worker 部署或数据库权限的人仍能更改存储。
- 相同来源的重复登录失败在 5 分钟内就近合并，保留次数及首次、末次时间。触发限流后先持久化首条记录，连续拒绝计数批量写入。若 DO 在写回前重启，可能少计最后几秒的限流请求。正常心跳、读取页面和终端数据帧均不写审计记录。

## 导出和加密归档

「导出 CSV」使用已加载的时间窗口和筛选条件，覆盖所有分页，每次最多 5,000 条。超过上限时请缩小筛选范围。文件是带 BOM 的 UTF-8，时间为 UTC，IP 始终脱敏。单条查看完整 IP 的授权不会改变导出内容。导出结果和记录数写入操作日志。

「R2 加密归档」默认关闭。启用、停用、立即归档均需独立二次验证。首次启用回填面板尚保留的日志，之后每天 UTC 00:00 增量归档。共享闹钟分批处理，每个文件最多 64 条，按任务截点的 UTC 日期写入 `audit/v1/YYYY-MM-DD/`。立即归档只在启用时可用。点击「刷新状态」查看进度。上传故障约 5 分钟后自动重试，缺少配置约 1 小时后重试。暂停会保留进度，已经发出的批次仍可能写入。长时间停用或故障超过本地保留期会产生缺档。

**归档包含完整来源 IP**。Worker 先用独立的 AES-256-GCM 密钥加密，再写入私有 R2。面板只提供状态和任务控制，不提供原文件下载。面板的 30 天清理不会删除 R2 对象，停用也不会删除。按需要设置存储桶生命周期并查看 [R2 计费说明](https://developers.cloudflare.com/r2/pricing/)。能部署 Worker 的管理员仍可访问运行时密钥。单个文件的验证无法证明整个桶没有缺档。

### 部署与恢复

测试环境在 `server/wrangler.toml` 的 `env.test` 下独立绑定存储桶。后续发布测试站在 `server/` 运行 `npm run deploy:test`，该命令保留用量统计变量。仅指定 Worker 名称不会选中测试环境的 R2 绑定。默认部署不依赖 R2。

其他部署请[新建私有存储桶](https://developers.cloudflare.com/r2/buckets/create-buckets/)，不要启用公开访问。按[绑定说明](https://developers.cloudflare.com/r2/api/workers/workers-api-usage/)在对应环境添加下列配置。示例用于默认环境。

```toml
[[r2_buckets]]
binding = "AUDIT_ARCHIVE"
bucket_name = "your-private-audit-bucket"
```

每个新环境首次配置时生成独立的 32 字节随机密钥。以下命令在 `server/` 运行，只针对示例中的默认环境。使用命名环境时，所有 Wrangler 命令均应添加相同的 `--env`。已有密钥时请保留原件并做好离线备份。

```sh
umask 077
mkdir -p "$HOME/.config/featherprobe"
key="$HOME/.config/featherprobe/audit-key.b64"
node -e 'require("node:fs").writeFileSync(process.argv[1],require("node:crypto").randomBytes(32).toString("base64")+"\n",{flag:"wx",mode:0o600})' "$key" &&
  npx wrangler secret put AUDIT_ARCHIVE_KEY < "$key" &&
  npx wrangler deploy --keep-vars
```

从 R2 下载 `.npag` 文件后，在受信任电脑上离线验证。把 `key` 设为该归档生成时使用的密钥路径。第一条命令只显示记录数，第二条排他创建权限为 0600 的 JSON 明文，避免把明文放入仓库或共享目录。轮换密钥前请等待未完成任务结束，保存原密钥以读取旧文件。

```sh
AUDIT_ARCHIVE_KEY="$(cat "$key")" node scripts/decrypt-archive.mjs "$HOME/Downloads/archive.npag"
AUDIT_ARCHIVE_KEY="$(cat "$key")" node scripts/decrypt-archive.mjs "$HOME/Downloads/archive.npag" "$HOME/.config/featherprobe/restored.json"
```

解密后可读到版本、对象路径、时间范围和 `rows`。重复失败合并可能令同一条记录出现在多个批次，按同一个 Hub 的 `id` 去重，保留 `count` 较大、`last_ts` 较新的版本。恢复工具仅导出文件，不回写线上数据库。

## 接口与回归

`GET /api/audit` 接受 `category=login|operation|terminal`，可组合 `action`、`status`、`server_id`、`q`（最多 80 个字符）、`from`（含）、`to`（不含）。`limit` 取 1 至 100，后续页将响应中的 `next` 作为 `before`。查询只返回允许展示的字段和筛选选项。

`POST /api/audit/:id/reveal` 使用新的 `totp` 或一次性 `proof`。Telegram 在现有授权流程中使用 `purpose=audit` 和数字 `audit_id`，凭证仅对发起会话及所选记录有效。接口响应均禁止缓存。

- `GET /api/audit/export.csv` 支持与查询相同的筛选参数，禁止携带 `before`、`limit`。超出 5,000 条返回 413。
- `GET /api/devices` 返回有效登录和通知状态。`PUT /api/devices/notifications` 接收布尔值 `enabled`。`POST /api/devices/revoke` 接收 `id` 和 `totp` 或 `proof`。Telegram 授权使用 `purpose=revoke`，`device_id` 为目标登录关联码或 `others`。
- `GET /api/audit/archive` 返回配置、开关、任务及执行时间。`POST /api/audit/archive` 接收 `action=enable|disable|run` 和 `totp` 或 `proof`。Telegram 授权使用 `purpose=archive`，`target` 与 `action` 一致。

在 `server/` 下运行 `npm run test:phase2` 验证审计、导出、会话撤销、私聊提醒、归档、重试、解密和隔离的本地 R2。终端、插件、心跳回执分别由 `npm run test:e2e`、`npm run test:plugins` 和 `npm run test:interval` 覆盖。默认采用隔离测试环境。
