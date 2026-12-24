# 系统性能诊断 0.2.0

在「插件商店」安装或更新「系统性能诊断」，在服务器页面进入插件、启用并开始检测。原「系统负载快照」使用相同的 `featherprobe-load` 标识，可直接更新。更新保留原启停状态。支持 Linux x86_64、aarch64，要求 Agent 0.5.0 及以上和 `plugin_generic_v1` 能力。不需要新权限或重启 Agent。

## 从一次卡顿开始排查

- **查看压力信号**。面板列出触发判断的实测值和建议。若没有触发提示，说明本次短采样未命中下述条件。瞬间峰值可能已过，请在卡顿发生时再测。
- **对照进程排行**。CPU 按采样期间的占用率排序，一个逻辑核满载为 100%，多线程进程可能超过 100%。内存按第二次采样的常驻内存（RSS）排序，共享页会被不同进程重复计入。两份榜单各取前十，可见进程不足时按实际数量显示。
- **区分计算、阻塞和宿主机调度**。CPU 忙碌时先检查高占用进程。忙碌度较低但 I/O 等待和阻塞数偏高时，优先排查磁盘延迟、并发读写和备份任务。CPU Steal 偏高时观察同一节点不同时段的调度情况。Swap 已占用本身不触发告警。

默认两次采样间隔 1 秒，可选 2 秒。每次进程扫描以 8,192 个进程和 750 毫秒为上限，排除插件自己。每个进程根据 PID 和启动时间匹配，按实际经过的单调时钟间隔计算 CPU 占用。刚出现的进程可能只有内存读数。权限、进程退出和容器隔离可能使榜单缺项。容器可见的系统统计可能来自宿主机，无法据此断言容器配额已经耗尽。

## 诊断规则

这些数值是本版面板用于提示排查方向的经验阈值，各条件独立。指标缺失时显示「—」，不将其当成 0。CPU 忙碌、Steal、I/O 等待、内存使用率中有缺失且没有触发任何压力提示时，面板明确提示无法完整判断。

| 观察项 | 触发条件 |
| --- | --- |
| CPU | 忙碌 ≥ 85% 或 CPU PSI ≥ 10% |
| 虚拟 CPU | Steal ≥ 5% |
| 内存和交换 | 内存使用率 ≥ 90%、内存 PSI ≥ 5%、Swap 换入或换出 ≥ 1 MiB/s 任一成立 |
| 磁盘 | I/O 等待 ≥ 10% 或 I/O PSI ≥ 10% |
| 近期负载 | 1 分钟平均负载超过可见逻辑核数、CPU 忙碌低于 85% 且没有其他压力信号 |

- [CPU 计时](https://man7.org/linux/man-pages/man5/proc_stat.5.html)取前八列的增量。忙碌排除 idle、iowait、steal，避免重复计算 guest。多核系统的 iowait 有局限，计数回退时不报告该段速率。
- [内存](https://man7.org/linux/man-pages/man5/proc_meminfo.5.html)按 1 − MemAvailable / MemTotal 计算使用率。Swap 换入、换出取 vmstat 的 pswpin、pswpout 增量乘实际页大小，除以采样时间。
- [Linux PSI](https://docs.kernel.org/accounting/psi.html)使用 CPU、I/O 和 memory 的 some avg10。它反映近期至少有一项任务等待对应资源的时间比例，和 1 或 2 秒采样的吞吐率窗口不同。
- [块设备](https://docs.kernel.org/admin-guide/iostats.html)取 /sys/block 整盘读写扇区增量，按 512 字节换算。排除 loop、ram、zram 和有下层设备的叠加设备，尽量避免分区或映射层重复计数。设备集合变化时速率留空。
- [进程统计](https://man7.org/linux/man-pages/man5/proc_pid_stat.5.html)仅读取 PID 目录下的 stat，使用 comm、utime、stime、starttime 和 rss。只读权限，不读取命令行、环境变量、用户名或可执行文件路径，不联网。

## 隐私、报告和资源预算

默认 `processes=top` 会将排行的短进程名、PID 和单项用量通过 Agent 回传面板，登录后的原始 JSON 下载也含这些信息。若只需要系统数据，请选「仅系统指标」（`processes=summary`），插件会跳过进程扫描。公开分享在写入快照前删除两组进程行。旧版公开链接仍使用原来的表格和图表。

[样本报告](report.example.json)使用模拟数据。前 22 行依次为系统指标，rank 为 0，pid 和 name 为空。visible 和 truncated 表示第二次采样可见的进程数及扫描是否受限，未扫描时都为空。之后的 cpu_top 行以百分比为单位，rss_top 行以 MiB 为单位，各自从 1 开始排名。Worker 按参数检查顺序、排名、字段范围和重复 PID。诊断与建议在面板按数据计算。

同样参数缓存 15 秒，两次实际启动至少间隔 60 秒。保留 0.1.0 的 5 秒运行上限、16 MiB 地址空间和 4,096 字节标准输出上限。没有持续运行的进程。异常长的进程名会按 UTF-8 字节边界缩短。

## 本地校验

在本目录使用 Rust 1.100.1，Python 校验环境见[插件标准](../../docs/plugin-standard.md)。Linux 环境可额外用 `cargo run --locked -- --json --seconds 1 --processes summary` 验证只采集系统指标。

```sh
cargo fmt --check
cargo test --locked
python3 -B ../../docs/plugin-v1.1/check.py --draft plugin.draft.json --report report.example.json
```

构建发布件时在仓库根目录设置 Rust 的路径映射，避免将构建环境路径写入二进制。

```sh
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/plugins/load/target}"
export RUSTFLAGS="--remap-path-prefix=$CARGO_HOME=/cargo --remap-path-prefix=$CARGO_TARGET_DIR=/target --remap-path-prefix=$(pwd -P)=/featherprobe"
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
cargo build --manifest-path plugins/load/Cargo.toml --release --locked --target aarch64-unknown-linux-musl --target x86_64-unknown-linux-musl
```

更新版本时同步调整 Cargo 版本、锁文件、样例、校验和展示，已发布的双架构附件可按[下载校验说明](../../docs/github-releases.md)核对。旧版本不可覆盖。
