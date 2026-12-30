# FeatherProbe 版本与下载校验

使用面板提供的命令[升级 Agent](../README.md#升级-agent)。[插件商店](plugin-store.md)按节点管理安装、更新、启停和卸载。开发者可查阅[社区插件投稿与审核进度](community-plugins.md)。以下版本对应本仓库的[发布清单](../server/src/release-lock.json)。

## 当前版本

| 组件 | GitHub Release | 最低 Agent 版本或附件说明 |
| --- | --- | --- |
| Agent | [0.17.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-agent-v0.17.0) | 两种架构的程序、SSH 采集器、摘要、安装器、公钥和签名更新清单 |
| 流媒体与 AI | [0.2.1](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-media-v0.2.1) | 0.3.0 |
| 回程线路检测 | [0.2.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-backtrace-v0.2.0) | 0.7.0 |
| 硬件测评 | [0.4.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-benchmark-v0.4.0) | 0.13.0 |
| Docker 容器监控 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-docker-v0.1.0) | 0.5.0 |
| IP 质量 | [0.2.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-ipquality-v0.2.0) | 0.5.0 |
| 系统性能诊断 | [0.2.1](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-load-v0.2.1) | 0.5.0，0.2.1 的 SSH 登录统计需 0.13.0 |
| 邮件可用性 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-mailcheck-v0.1.0) | 0.13.0 |
| 网络环境诊断 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-netdiag-v0.1.0) | 0.13.0 |
| 分地区测速 | [0.2.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-regionspeed-v0.2.0) | 0.16.0，社区试点限 IPv4 下载，国内测速点需配置已授权的服务 |
| 安全巡检 | [0.2.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-security-v0.2.0) | 0.5.0 |
| TCP 回程线路检测 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-tcproute-v0.1.0) | 0.13.0，需显式开启 TCP 代测 |
| 路由跟踪工具 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-trace-v0.1.0) | 0.5.0 |
| 全国三网质量 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-trinet-v0.1.0) | 0.13.0 |

表中最低版本表示插件所需的协议能力。首次部署请使用本页的 FeatherProbe Agent 0.17.0。[选择单张网卡统计流量](operations.md#近-7-天流量)需要 Agent 0.17.0 或更高版本。可选的 [SSH 登录失败统计](../collectors/ssh-summary/README.md) 默认关闭，需单独安装和授权。Agent 0.17.0 附带的采集器与 0.15.0 内容相同。

## 下载校验

每个版本还提供 `SHA256SUMS`。下载同一版本的全部附件后，可在独立目录执行 `sha256sum -c SHA256SUMS` 检查传输完整性。需要验证来源时，另行核对可信源码中的[发布清单](../server/src/release-lock.json)和内置公钥。Agent 和插件使用各自的 Ed25519 公钥。0.15.0 后补的 `agent-release.json` 单独验签，保留最初的 `SHA256SUMS`。

面板把安装脚本的摘要写入安装、升级命令。脚本固定各架构 Agent 摘要。Agent 根据插件 ID、版本和架构拼出 GitHub 路径，验证插件签名和文件摘要。下载不包含面板令牌。VPS 需可经 HTTPS 访问 `github.com`、`release-assets.githubusercontent.com` 和 `objects.githubusercontent.com`。

## Agent 更新清单

Hub 在 GitHub 最近 60 个发布中选择版本号最高的正式版 `featherprobe-agent-vX.Y.Z`，跳过插件、草稿和预发布。Hub 请求公开的发布列表和 `agent-release.json`，请求中不含节点资料、面板登录信息或 GitHub 令牌。检查失败、清单缺失、同版本摘要变动或版本回退时，继续使用上次已验证版本或面板内置版本。检查更新不会操作 VPS。

发布者需先核对 Cargo 版本、两份安装脚本、架构产物及其摘要和 `server/src/release-lock.json`。在已审核的工作区使用 Node.js 22 运行以下命令，参数为同一版本的附件目录。

```sh
node scripts/sign-agent-release.mjs /path/to/release-assets
```

将生成的 `agent-release.json` 和安装器、双架构附件一起上传到对应的 GitHub Release。私钥为独立的 Ed25519 PKCS#8 PEM，默认从 `~/.config/featherprobe/agent-release.pem` 读取，也可通过 `FEATHERPROBE_AGENT_SIGNING_KEY` 指定文件路径。密钥文件限本人读取，放在仓库及附件目录之外。面板只包含[公钥和签名格式](../server/src/agent-manifest.js)。

签名覆盖协议标识、清单格式版本、仓库名、Agent 版本、安装器及 x86_64 和 aarch64 程序的 SHA-256。Hub 核对清单签名、标签和三项 GitHub 附件摘要，使用固定的下载路径生成安装、升级和迁移命令。新版本发布时同步更新面板的内置版本、迁移脚本及其摘要，并将已签名清单存为回归测试样本。

## 从测试版重新安装

从旧版 NodePulse 迁移到 FeatherProbe Agent 0.17.0 时，先在服务器详情的「验机与插件」查看旧插件清单，再进入该节点「设置 → 迁移旧版 Agent」复制命令。结束检测和终端会话后，在独立 SSH 或 VPS 控制台执行。迁移会停止旧服务，请勿使用面板自带终端。迁移沿用原节点和插件安装授权。旧插件文件保留，需从商店重新安装。详见[迁移说明](operations.md)。

## 恢复测试文件

部署面板和构建 Agent 发布版无需下载旧程序。全新克隆后，如需执行依赖已发布程序的测试，请安装 Python 3.10+ 和 curl，在仓库根目录运行[恢复脚本](../scripts/restore-releases.py)。

```sh
python3 scripts/restore-releases.py
```

恢复脚本根据发布清单下载缺失的测试文件，核对长度和 SHA-256，遇到内容不一致的现有文件会停止。通用插件的版本描述与签名随源码保存。[通用插件离线校验](plugin-standard.md#通用插件离线校验)需要单独准备 Python 环境。
