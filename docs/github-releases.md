# FeatherProbe 版本与下载校验

使用面板提供的命令[升级 Agent](../README.md#升级-agent)。[插件商店](plugin-store.md)按节点管理安装、更新、启停和卸载。开发者可查阅[社区插件投稿与审核进度](community-plugins.md)。以下版本对应本仓库的[发布清单](../server/src/release-lock.json)。

## 当前版本

| 组件 | GitHub Release | 最低 Agent 版本或附件说明 |
| --- | --- | --- |
| Agent | [0.13.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-agent-v0.13.0) | 两种架构的程序、SSH 采集器、摘要、安装器和公钥 |
| 流媒体与 AI | [0.2.1](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-media-v0.2.1) | 0.3.0 |
| 回程线路检测 | [0.2.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-backtrace-v0.2.0) | 0.7.0 |
| 硬件测评 | [0.4.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-benchmark-v0.4.0) | 0.13.0 |
| Docker 容器监控 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-docker-v0.1.0) | 0.5.0 |
| IP 质量 | [0.2.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-ipquality-v0.2.0) | 0.5.0 |
| 系统性能诊断 | [0.2.1](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-load-v0.2.1) | 0.5.0，0.2.1 的 SSH 登录统计需 0.13.0 |
| 邮件可用性 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-mailcheck-v0.1.0) | 0.13.0 |
| 网络环境诊断 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-netdiag-v0.1.0) | 0.13.0 |
| 分地区测速 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-regionspeed-v0.1.0) | 0.13.0，国内测速点需配置已授权的服务 |
| 安全巡检 | [0.2.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-security-v0.2.0) | 0.5.0 |
| TCP 回程线路检测 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-tcproute-v0.1.0) | 0.13.0，需显式开启 TCP 代测 |
| 路由跟踪工具 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-trace-v0.1.0) | 0.5.0 |
| 全国三网质量 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-trinet-v0.1.0) | 0.13.0 |

[系统性能诊断](../plugins/load/README.md) 支持从「系统负载快照」0.1.0 直接更新，沿用 `nodepulse-load`、`system.read` 和 Agent 0.5.0 的最低要求。

安装 Agent 后，可选的 [SSH 登录失败统计](../collectors/ssh-summary/README.md)默认关闭。Agent 0.13.0 通过商店安装时使用固定的 0.10.0 采集器，见[版本、长度和摘要](../agent/src/plugins/management/install/collector.rs)。

## 下载校验

每个版本还提供 `SHA256SUMS`。下载同一版本的全部附件后，可在独立目录执行 `sha256sum -c SHA256SUMS` 检查传输完整性。需要验证来源时，另行核对可信源码中的[发布清单](../server/src/release-lock.json)和内置公钥。Agent 采用固定 SHA-256，插件另有 Ed25519 签名。

面板把安装脚本的摘要写入安装、升级命令。脚本固定各架构 Agent 摘要。从 0.8.0 起，Agent 根据插件 ID、版本和架构拼出 GitHub 路径，验证插件签名和文件摘要。下载不包含面板令牌。VPS 需可经 HTTPS 访问 `github.com`、`release-assets.githubusercontent.com` 和 `objects.githubusercontent.com`。

0.8.0 之前的节点可沿用原始面板下载路径。Worker 仅转发清单列出的文件，校验长度和 SHA-256 后返回。GitHub 不可达或校验失败会返回 502。`server/public/.assetsignore` 将二进制、描述和签名排除在静态资源部署之外。已安装插件继续使用本地副本。

## 仓库迁移

FeatherProbe 羽毛探针使用 `milo-dev-tools/featherprobe`。仓库名不参与插件签名。插件 ID、签名消息前缀、版本标签和 Linux 程序名仍沿用 `nodepulse-`。原有的服务、配置和已安装插件可继续使用。

- **管理现有节点**　Agent 0.8.0 和同版安装脚本固定了原仓库地址，且只允许一次跳转到 GitHub 的发布资源域名。若请求先转到新仓库，旧版会拒绝下载。请在已更新的面板中重新复制升级命令，按[升级步骤](../README.md#升级-agent)更新到 0.13.0，再在插件商店重试。无需重建节点或更换令牌。

## 恢复测试文件

部署面板和构建 Agent 发布版无需下载旧程序。全新克隆后，如需执行依赖已发布程序的测试，请安装 Python 3.10+ 和 curl，在仓库根目录运行[恢复脚本](../scripts/restore-releases.py)。

```sh
python3 scripts/restore-releases.py
```

恢复脚本根据发布清单下载缺失的测试文件，核对长度和 SHA-256，遇到内容不一致的现有文件会停止。通用插件的版本描述与签名随源码保存。[通用插件离线校验](plugin-standard.md#通用插件离线校验)需要单独准备 Python 环境。
