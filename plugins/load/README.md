# 系统负载快照

`nodepulse-load` 是 [NodePulse 插件标准 v1.1](../../docs/plugin-standard.md) 的通用插件。需要 Linux x86_64 或 ARM64、Agent 0.5.0 以上（含）和 `plugin_generic_v1` 能力。无第三方运行依赖，无持续采集进程。

在插件商店为节点安装后，打开服务器页面的负载图标并启用。进入「检测与报告」，选择 1、5、15 分钟中的一个或多个窗口。每次运行仅读取一次 `/proc/loadavg`。各窗口对应 Linux 已计算的平均负载，单位为任务数。读数与 CPU 使用率含义不同，应结合 CPU 核数和 I/O 情况判断。报告缓存 15 秒，两次实际启动至少间隔 60 秒。

## 开发验证

在本目录执行。选择顺序决定结果行和图表的顺序。无法读取时返回 `load: null` 与 `status: "unavailable"`，无效选项退出 2 且标准输出为空。

```sh
cargo test --offline --locked
cargo run --offline --quiet --locked -- --json --windows 15,1
```

[开发草稿](plugin.draft.json) 定义参数与视图，[签名描述](plugin.json) 包含发布件信息。[示例报告](report.example.json) 使用默认的三个窗口。重新发布时同步更新 Cargo 版本、锁文件、测试、草稿与样本，构建新的双架构制品后按[标准第 9 节](../../docs/plugin-standard.md#通用插件上架命令)审核和签名。现有版本不可覆盖。

```sh
# 需事先安装两个 musl target 及交叉链接工具
for arch in x86_64 aarch64; do
  target="$arch-unknown-linux-musl"
  cargo build --locked --release --target "$target" --target-dir target
  cp "target/$target/release/nodepulse-load" "dist/nodepulse-load-linux-$arch"
done
```
