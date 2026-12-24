# 面板与节点维护

首次搭建请从[接入第一台 VPS](../README.md#如何接入第一台-vps)开始。已有站点请先确认当前的 Worker 名、域名和环境。面板、Agent 和插件可以分别更新。

## 安装与排查

面板生成的[安装命令](../server/src/releases.js)使用 `curl`、`sha256sum` 和 `sudo bash`。标准[安装脚本](../install.sh)要求 Linux、systemd 和 root 权限，按 `uname -m` 选择 x86_64 或 aarch64 发布包。

| 现象 | 先检查什么 |
| --- | --- |
| 下载脚本或程序失败 | 确认 VPS 可以通过 HTTPS 访问 `github.com`、`release-assets.githubusercontent.com` 和 `objects.githubusercontent.com`。下载请求不携带节点令牌。 |
| SHA-256 不匹配 | 核对脚本和程序的版本、架构及[发布清单](../server/src/release-lock.json)，重新下载对应文件。校验失败时不要继续执行。 |
| 服务启动失败 | 在 VPS 本机运行 `sudo systemctl status featherprobe-agent.service` 和 `sudo journalctl -u featherprobe-agent.service -n 50 --no-pager`，查看最近一次错误。 |
| 服务运行中，面板显示离线 | 检查面板 HTTPS 地址、出站 WSS 连接和节点 ID。代理环境参阅 [HTTP CONNECT 配置](../agent/README.md#代理)。 |
| 节点在线，无法安装插件 | 核对节点授权、Agent 版本和目标目录权限。参阅[插件清单和故障排查](plugin-store.md#清单和故障排查)。 |

标准安装将连接配置写入 `/etc/featherprobe/agent.env`，文件权限为 `600`。服务端仅保存节点令牌的 SHA-256 摘要。不要公开原始配置、安装命令或未经检查的日志。若令牌泄露，删除对应节点以撤销令牌，重新添加并安装。删除节点也会删除其历史指标。

### 首次离线安装

VPS 无法直接访问 GitHub 时，可在另一台电脑从[同一版本](github-releases.md#当前版本)下载 `install.sh` 和对应架构的程序。[核对摘要](github-releases.md#下载校验)后复制到 VPS。Agent 运行时仍需连接面板。

以 root 身份运行下面的示例，将路径、地址、节点 ID 和令牌替换为本机值。示例使用 x86_64，默认不授予插件管理权限。

```bash
FEATHERPROBE_BINARY=/root/featherprobe-agent-x86_64 \
FEATHERPROBE_SERVER=https://panel.example.com \
FEATHERPROBE_ID='<节点 ID>' FEATHERPROBE_TOKEN='<节点令牌>' \
bash /root/install.sh
```

安装器仍会检查内置摘要。可用 `FEATHERPROBE_SHA256` 追加一次校验。安装器拒绝自定义下载地址，`--upgrade` 不接受本地发布包。不使用 systemd 时，可按 [Agent 手动运行说明](../agent/README.md#运行)配置自己的进程管理器。

## 日常监控与告警

- **分组**　在「添加服务器」中选择或新建分组，在节点设置中修改。未分组的服务器单独展示。
- **节点详情**　概览提供实时指标、24 小时趋势和系统信息。可生成 1200 × 630 的分享卡，导出前按需隐藏主机名、IP、地区和运营商。切换到「终端」「验机与插件」「告警」或「设置」不会结束已打开的终端会话。
- **上报间隔**　在「设置 → 面板偏好」配置全局值。在节点设置中选择「跟随全局」或固定为 2 秒、5 秒。保存后查看节点确认的实际间隔。离线节点重连后同步。[设置上报间隔](../server/README.md#指标上报间隔心跳)
- **告警**　「告警」保留最近 200 条记录，可筛选进行中和全部。查看某一台的事件时，打开「服务器 → 详情 → 告警」。恢复后原事件标记为已恢复，并新增恢复消息。
- **通知**　Telegram 和 Webhook 默认关闭，不影响记录告警。在设置中分别开启并测试。CPU、内存和磁盘的默认阈值为 85%。同一节点同类通知默认冷却 30 分钟，恢复通知除外。离线通知默认等待约 1 分钟。插件有[独立的定时检测和告警配置](plugin-automation.md)。
- **审计**　在「分享与管理 → 日志审计」查看登录、操作和终端记录，按关联码追踪事件。导出 CSV 前核对筛选条件。启用可选的 R2 加密归档前请备份密钥。[设备管理和保留规则](audit.md)

## 更新面板

在原部署目录核对 [Wrangler 配置](../server/wrangler.toml)，保留原 Worker 名、域名、密钥及 Durable Object 绑定。已设置 `ADMIN_PASSWORD` 的站点继续使用原口令，无需重新设置安装码。新站也可选择[预设管理员口令](../server/README.md#部署到-cloudflare)。

在更新后的 `server/` 目录运行以下命令。将示例名替换成**实际已部署的脚本名**。`--keep-vars` 用于保留控制台中配置的变量。

```bash
npm ci
npx wrangler login
npm run deploy -- --name '已部署的脚本名' --keep-vars
```

命名环境请明确指定对应环境。仓库的 `npm run deploy:test` 使用项目测试环境的 R2 绑定。升级后核对现有节点和历史曲线。回退到旧版前先查看[历史数据格式说明](cloudflare-usage.md#额度变化的原因)，旧版可能无法读取新格式。

## 更新 Agent

1. 先结束该节点上的检测任务和终端会话。在「服务器详情 → 设置」复制升级命令，核对目标 VPS。
2. 在原脚本安装的节点执行命令。命令校验安装脚本，脚本再校验程序并重启服务。只用 `--upgrade` 时保留原连接配置、上报间隔和插件授权，不能同时传 `--interval`。
3. 节点重连后检查版本、上报间隔和插件清单。已手动部署的节点需自行下载同一版本的 `featherprobe-agent-x86_64` 或 `featherprobe-agent-aarch64`，核对摘要后替换程序并按原配置重启。

若需同时调整插件管理权限，可在安装脚本的 `--upgrade` 参数后追加 `--allow-plugin-install` 或 `--disable-plugin-install`。旧版 Media 可能保留独立标记 `.media-managed`。请按[授权范围和撤销](plugin-store.md#授权范围和撤销)检查已有插件。

FeatherProbe Agent 从 0.14.0 起使用独立的服务、配置目录和插件签名标识。请先更新面板，结束测试节点上的终端会话和检测任务，停止并禁用旧服务。再从新版面板复制首次安装命令，在 VPS 上执行，按需重新授权并安装插件。旧测试版不能使用 `--upgrade` 原地切换。

## 停用和移除节点

**临时停用**时在 VPS 执行 `sudo systemctl disable --now featherprobe-agent.service`。需要恢复时执行 `sudo systemctl enable --now featherprobe-agent.service`。这两条命令适用于标准安装，保留本机配置和面板记录。

**永久移除**时，建议按以下顺序操作。

1. 先保存需要的报告和历史数据。趁节点在线，关闭终端，按需卸载已安装的[采集器](../collectors/ssh-summary/README.md)和[插件](plugin-store.md#安装更新和运行)。
2. 在 VPS 停用服务，确认 `systemctl is-active featherprobe-agent.service` 返回 `inactive`。在面板删除节点，使令牌失效并清除该节点的历史指标。此操作不会删除 VPS 上的文件。
3. 核对并移除标准安装创建的 `/etc/systemd/system/featherprobe-agent.service`、`/usr/local/bin/featherprobe-agent` 和 `/etc/featherprobe/agent.env`，然后运行 `sudo systemctl daemon-reload`。
4. 若 `/usr/local/bin/featherprobe-agent` 是指向上述程序的符号链接，可一并移除。检查 `/usr/local/libexec/featherprobe/` 是否残留自行安装的组件，逐项确认归属再清理。
