# FeatherProbe 版本与下载校验

使用面板提供的命令[升级 Agent](../README.md#升级-agent)。[插件商店](plugin-store.md)按节点管理安装、更新、启停和卸载。开发者可查阅[社区插件投稿与审核进度](community-plugins.md)。以下版本对应本仓库的[发布清单](../server/src/release-lock.json)。

## 当前版本

| 组件 | GitHub Release | 最低 Agent 版本或附件说明 |
| --- | --- | --- |
| Agent | [0.15.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-agent-v0.15.0) | 两种架构的程序、SSH 采集器、摘要、安装器和公钥 |
| 流媒体与 AI | [0.2.1](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-media-v0.2.1) | 0.3.0 |
| 回程线路检测 | [0.2.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-backtrace-v0.2.0) | 0.7.0 |
| 硬件测评 | [0.4.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-benchmark-v0.4.0) | 0.13.0 |
| Docker 容器监控 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-docker-v0.1.0) | 0.5.0 |
| IP 质量 | [0.2.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-ipquality-v0.2.0) | 0.5.0 |
| 系统性能诊断 | [0.2.1](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-load-v0.2.1) | 0.5.0，0.2.1 的 SSH 登录统计需 0.13.0 |
| 邮件可用性 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-mailcheck-v0.1.0) | 0.13.0 |
| 网络环境诊断 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-netdiag-v0.1.0) | 0.13.0 |
| 分地区测速 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-regionspeed-v0.1.0) | 0.13.0，国内测速点需配置已授权的服务 |
| 安全巡检 | [0.2.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-security-v0.2.0) | 0.5.0 |
| TCP 回程线路检测 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-tcproute-v0.1.0) | 0.13.0，需显式开启 TCP 代测 |
| 路由跟踪工具 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-trace-v0.1.0) | 0.5.0 |
| 全国三网质量 | [0.1.0](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-trinet-v0.1.0) | 0.13.0 |

表中最低版本表示插件所需的协议能力。首次部署请使用本页的 FeatherProbe Agent 0.15.0。可选的 [SSH 登录失败统计](../collectors/ssh-summary/README.md) 默认关闭，采集器随 Agent 0.15.0 发布，需单独安装和授权。

## 下载校验

每个版本还提供 `SHA256SUMS`。下载同一版本的全部附件后，可在独立目录执行 `sha256sum -c SHA256SUMS` 检查传输完整性。需要验证来源时，另行核对可信源码中的[发布清单](../server/src/release-lock.json)和内置公钥。Agent 采用固定 SHA-256，插件另有 Ed25519 签名。

面板把安装脚本的摘要写入安装、升级命令。脚本固定各架构 Agent 摘要。Agent 根据插件 ID、版本和架构拼出 GitHub 路径，验证插件签名和文件摘要。下载不包含面板令牌。VPS 需可经 HTTPS 访问 `github.com`、`release-assets.githubusercontent.com` 和 `objects.githubusercontent.com`。

## 从测试版重新安装

从旧版 NodePulse 迁移到 FeatherProbe Agent 0.15.0 时，先在服务器详情的「验机与插件」查看旧插件清单，再进入该节点「设置 → 迁移旧版 Agent」复制命令。结束检测和终端会话后，在独立 SSH 或 VPS 控制台执行。迁移会停止旧服务，请勿使用面板自带终端。迁移沿用原节点和插件安装授权。旧插件文件保留，需从商店重新安装。详见[迁移说明](operations.md)。

## 恢复测试文件

部署面板和构建 Agent 发布版无需下载旧程序。全新克隆后，如需执行依赖已发布程序的测试，请安装 Python 3.10+ 和 curl，在仓库根目录运行[恢复脚本](../scripts/restore-releases.py)。

```sh
python3 scripts/restore-releases.py
```

恢复脚本根据发布清单下载缺失的测试文件，核对长度和 SHA-256，遇到内容不一致的现有文件会停止。通用插件的版本描述与签名随源码保存。[通用插件离线校验](plugin-standard.md#通用插件离线校验)需要单独准备 Python 环境。
