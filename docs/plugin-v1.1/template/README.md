# featherprobe-load

这是 FeatherProbe 插件标准 v1.1 的独立 Rust 示例，规范见仓库中的 `docs/plugin-standard.md`。每次调用读取一次 Linux 的 `/proc/loadavg`，只使用前三个负载均值，输出单行 JSON 后退出。权限为 `system.read`，无需网络或第三方依赖。

这是普通权限示例。无法读取时保留所选窗口并返回 `unavailable` 和 `null`，真实的零负载仍为 `ok` 和 `0`。每次运行最多 5 秒，地址空间 16 MiB，标准输出 4096 字节，标准错误 1024 字节，最短调用间隔 60 秒，缓存 15 秒。

社区投稿请从[社区模板](https://github.com/milo-dev-tools/featherprobe-plugins/tree/main/template)创建插件，按[权限规范](../../plugin-permissions.md)列明数据范围和失败行为。高级权限和高消耗需求请先[提交提案](https://github.com/milo-dev-tools/featherprobe-plugins/issues/new?template=capability-review.yml)。

## 本地试跑

在本目录运行以下命令。开发环境需要 Rust 和 Cargo，编译后的程序可独立运行。

```sh
cargo test --locked --offline
cargo run --quiet --locked --offline -- --version
cargo run --quiet --locked --offline -- --json
cargo run --quiet --locked --offline -- --json --windows 15,1
```

`--windows` 对应清单中的 `enum_list`，默认值为 `1,5,15`。每个窗口只允许出现一次。参数有误时退出码为 2，标准输出为空。每个所选窗口按传入顺序返回一行结果，唯一键为 `window_min`。

| 字段 | 含义 |
| --- | --- |
| `window_min` | 整数，取值为 1、5 或 15，单位为分钟 |
| `load` | 对应窗口的系统平均负载，范围为 0 到 1,000,000。缺失时为 `null` |
| `status` | 有效样本为 `ok`。非 Linux、读取失败或样本无效时为 `unavailable` |

数据不可用时仍可成功生成报告，退出码为 0。可用[固定报告样本](report.example.json)核对正常数值的展示。

## 复制成新插件

在仓库根目录运行以下命令，将源码和[清单草稿](plugin.draft.json)复制到新的插件目录。示例使用 `my-plugin`，请按实际插件名调整目标路径。目标目录应当尚未存在。

```sh
mkdir plugins/my-plugin && (
  cd docs/plugin-v1.1/template &&
  cp -R Cargo.toml Cargo.lock src tests README.md .gitignore plugin.draft.json report.example.json ../../../plugins/my-plugin/
)
```

更名时将 ID 设为 `featherprobe-<目录名>`，同步更新 Cargo 包名、测试里的二进制名称、清单和样本，执行 `cargo generate-lockfile --offline` 后重新测试。新增自由文本字段时请使用 JSON 序列化库，示例中的字符串拼接仅适用于固定枚举和已校验数值。发布前按标准补齐 Linux 双架构构建、签名、授权和实机验证。
