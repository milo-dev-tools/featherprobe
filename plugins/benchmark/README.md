# 硬件测评 0.1.0

单线程硬件测评：CPU 单核、内存带宽与临时文件顺序读写，汇总为综合分。网络测速不做，报告固定一行 `network` 状态 `unavailable` 并注明未测，避免消耗流量。

## 上架状态：待二期高开销执行器（当前不可上架）


`metadata.min_agent_version` 暂填 `0.5.0` 仅为占位；实际上架需要二期高开销执行器，所需 Agent 版本号待定，届时须同步更新草稿与本说明，并按标准补齐逐次确认、专用临时目录与剩余空间下限等本机策略后再走发布流程。

## 测什么

| 项目 | 方法 | 上限 |
| --- | --- | --- |
| CPU 单核 | 整数与哈希混合循环（乘法、异或移位、旋转），单线程计时，`black_box` 防优化消除 | 运行时长 ≤ `seconds` 秒 |
| 内存带宽 | 16 MiB 缓冲（两个 8 MiB 半区来回顺序拷贝），计拷贝 MiB/s | 运行时长 ≤ `seconds` 秒，缓冲 16 MiB |
| 磁盘顺序读写 | 在 `TMPDIR`（未设置时 `/tmp`）下以进程号加随机后缀唯一命名、`create_new` 创建临时文件，1 MiB 块顺序写、`fsync` 后计时，再顺序读回并校验字节数 | 文件 `disk_mib` MiB，只写一遍、读一遍 |

参数：`disk_mib` 整数 16–256，默认 64（临时文件大小）；`seconds` 整数 1–5，默认 2（CPU、内存单项时长上限，磁盘项不受此限）；`items` 枚举列表，可选 `cpu`、`memory`、`disk`，默认全选。未选项目对应行状态为 `unavailable`、说明 `not_selected`，数值为空，不用零代替。

磁盘项的注意事项：

- **写入量**：每次运行写入 `disk_mib` MiB（默认 64，最大 256），与 `cost.temporary_bytes` 上限一致；频繁运行会产生相应写入磨损。
- **剩余空间**：写前用 `statvfs` 检查临时目录所在文件系统可用空间，不足文件大小两倍时拒绝运行并报告 `insufficient_space`，不硬写；无法确定剩余空间时尝试写入，失败降级为 `unavailable`。
- **清理**：临时文件由 Drop guard 持有，成功、失败和内部软截止中止各路径都在退出前删除，权限为 `0600`；文件名唯一且以 `create_new` 创建，不覆盖既有文件。若进程被执行器强杀（SIGKILL）则无法自清理，二期执行器须提供专用临时目录并在任务回收时清扫残留。
- **口径**：写入计时包含 `fsync`；读回可能命中页缓存，`TMPDIR` 若为 tmpfs 则测的是内存文件系统而非物理磁盘，数值只反映临时目录所在文件系统的顺序吞吐，不代表整盘性能。错误说明只给类别（如 `create_failed`、`write_failed`、`sync_failed`、`read_failed`、`verify_failed`、`timeout`、`insufficient_space`），不回传路径细节。在现行 Agent seccomp 环境下创建文件会被拒，报告为 `create_failed`，属预期行为。

## 分数公式

各分项先归一化为「分」，基准均为 1000 分，单项封顶 3000 分（避免 tmpfs 或大缓存把总分拉爆）：

- CPU 分 `cpu_score = cpu_ops / 100000`，即单核 1 亿 ops/s 为 1000 分。
- 内存分 = `memory_mib_s / 10`，即 10000 MiB/s 为 1000 分。
- 磁盘分 = `avg(disk_write_mib_s, disk_read_mib_s) / 0.5`，即平均 500 MiB/s 为 1000 分；只有一个方向可用时用该方向。

综合分 `total_score = 0.5 × CPU 分 + 0.25 × 内存分 + 0.25 × 磁盘分`。缺项（未选或测评失败、磁盘只有一个方向）时按可用项权重重新归一化计算，状态标为 `partial` 并注明「缺项已按可用项重算」；无任何可用项时综合分为空、状态 `unavailable`。

[样本报告](report.example.json)使用模拟数据且与默认参数一致：CPU 1.2 亿 ops/s（1200 分）、内存 12000 MiB/s（1200 分）、磁盘写 600、读 1400 MiB/s（平均 1000，2000 分），综合分 `0.5×1200 + 0.25×1200 + 0.25×2000 = 1400`。报告固定 10 行，行键为 `kind` 与 `rank`（`rank` 恒为 0），依次为 `cpu_score`、`cpu_ops`、`memory_mib_s`、`disk_write_mib_s`、`disk_read_mib_s`、`total_score`、`cores`、`mem_total_mib`、`disk_file_mib`、`network`。环境行给出逻辑核数、内存总量与临时文件实际大小（MiB，未创建时为空）。单行 JSON 加 LF 不超过 8192 字节。

## 资源预算与限频

| 预算项 | 上限 |
| --- | --- |
| 单次时长 | CPU、内存各 ≤ `seconds` 秒（默认 2、最大 5）；磁盘写+读各一遍文件大小；插件内部 55 秒软截止，声明超时 60 秒 |
| CPU 线程 | 1（`cost.cpu_threads: 1`），单核满载约 `seconds` 秒 |
| 内存峰值 | 地址空间声明 32 MiB（通用执行器上限 40 MiB），其中拷贝缓冲 16 MiB、磁盘块 1 MiB |
| 临时文件 | `disk_mib` MiB（默认 64、最大 256，`cost.temporary_bytes: 268435456`），写一遍读一遍后删除；剩余空间不足文件两倍时拒绝 |
| 网络流量 | 0 字节，不联网、不测速 |
| 限频与缓存 | 两次启动最小间隔 600 秒，`cache_ttl_sec: 0` 不缓存、不自动重试 |

stdout 上限 8192 字节、stderr 1024 字节。不读取进程、环境变量（仅 `TMPDIR` 决定临时目录）、用户名或主机名；报告只含测评数值、逻辑核数与内存总量，可分享。**单次测量受邻居负载、宿主机抢占与缓存状态影响，结果只反映测量时刻，不代表商家承诺或长期性能。**

## 本地校验

在本目录运行。Python 校验环境见[插件标准](../../docs/plugin-standard.md)第 1 节。注意实跑磁盘项会在 `TMPDIR` 或 `/tmp` 写入临时文件（下例 16 MiB），运行后自动删除。

```sh
cargo fmt --check
cargo test --locked
python3 -B ../../docs/plugin-v1.1/check.py --draft plugin.draft.json --report report.example.json
cargo run --locked -- --json --disk-mib 16 --seconds 1
```

参数错误时退出码为 2 且 stdout 为空。`--help` 含磁盘写入与网络不测的提示，`--version` 输出 `nodepulse-benchmark 0.1.0`，两者离线可用。
