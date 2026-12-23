# 社区插件投稿与审核进度

请到 [featherprobe-plugins](https://github.com/milo-dev-tools/featherprobe-plugins/blob/main/CONTRIBUTING.md) 提交源码。安装包统一发布在 [FeatherProbe Releases](https://github.com/milo-dev-tools/featherprobe/releases)。作者不需要官方仓库写权限或 Cloudflare 凭据。

## 先确认投稿范围

[普通权限插件](plugin-standard.md#44-权限分级与资源预算)提交源码 PR。核对 `manifest.permissions` 是否符合实际行为。联网插件还应在 `metadata.description` 说明目标和外发数据。权限不足时应明确显示未检查，检查不到数据不能报告为零次或安全。更新时不得扩大权限、提高资源上限或缩短调用间隔。

高级权限和高消耗功能目前仅接受[专项审核提案](https://github.com/milo-dev-tools/featherprobe-plugins/issues/new?template=capability-review.yml)。前者评估最小操作范围、逐节点许可、逐次二次验证、审计、结果隔离和撤销。后者评估最长运行时间、线程数、流量、临时空间、取消与清理方案。两项可同时适用。只使用虚构数据讨论，避免公开日志或凭据。

提案获认可后仍需完成执行策略与安全验证。社区插件不能复用官方插件的 [SSH 统计](../collectors/ssh-summary/README.md)授权。`benchmark` 为官方保留名称，硬件测评的执行权限也不向社区插件开放。

## 提交源码

1. 从[社区仓库](https://github.com/milo-dev-tools/featherprobe-plugins)的 `main` 创建分支，按[投稿指南](https://github.com/milo-dev-tools/featherprobe-plugins/blob/main/CONTRIBUTING.md)使用 `tools/new.py` 生成 Rust 项目。
2. 按[插件标准](plugin-standard.md)编写源码和测试，提交锁文件、清单草稿、脱敏的示例报告与使用说明。PR 中说明权限、外部访问、资源上限、依赖许可和报告中可公开的字段。请勿提交二进制、真实日志或凭据。
3. 可选提交 `plugins/<slug>/icon.svg`，在 PR 中说明图案来源与分发许可。参考[社区图标示例](https://github.com/milo-dev-tools/featherprobe-plugins/blob/main/template/icon.svg)和[独立图标要求](plugin-standard.md#独立图标)。无图标时面板使用备用图标。
4. 每个 PR 只提交一个插件，目标分支选 `main`。检查 `Validate plugin` 的运行结果，并关注 PR 中的修改意见。

## 查询审核进度

将 `123` 换成社区仓库的 PR 编号，无需登录。

```sh
curl -i -sS https://console.featherprobe.com/api/submissions/123
```

请核对响应中的 `sha` 与 PR 最新提交。`ci` 记录自动检查结果，`decision` 表示审核进度。`pending` 为待审，`blocked` 为暂时阻塞，`changes` 为需要修改，`approved` 为审核通过。404 表示尚无同步记录。新提交需要重新核对，详见[接口说明](project-console.md#社区插件投稿)。

## 发布与上架

自动检查、人工审核、发布和上架分开进行。PR 合并或审核通过后，仍需等对应版本进入[公开目录](https://console.featherprobe.com/api/plugins)。作者可在已[接入官方服务](project-console.md)的面板中刷新商店，核对插件详情中的作者、源码提交、PR、版本与权限，按[商店使用说明](plugin-store.md)在自己的测试节点验证。

更新插件时递增版本，并重新提交源码 PR。已发布版本及其图标不可就地替换。下架不会自动删除节点上的插件，用户可在服务器页面停用或卸载。
