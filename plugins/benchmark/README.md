# 硬件测评 0.2.0

可只测网络，也可与 CPU、内存和磁盘一起测。默认不联网。勾选网络后，节点向 Cloudflare 测速，上传和下载合计 10–500 MiB，协议开销另计。网络结果不计入硬件综合分。

## 接入与确认

[GitHub Release](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-benchmark-v0.2.0) 提供两种 Linux 架构的程序、签名描述和校验和。安装与运行要求 Agent 0.12.0 或更高版本，且节点已协商 `plugin_benchmark_v1`。每次运行前请核对节点、插件版本、选项、CPU 占用、磁盘写入量和网络流量。取消、超时或更改参数都需要重新确认。已安装插件不会自动运行。

从 0.1.0 升级时需确认新增的 `network.bulk` 权限。已安装的旧版仍可运行原来的硬件项目。签名描述限定 `benchmark` 分类及 `cpu.benchmark`、`disk.temporary`、`system.read`、`network.bulk` 权限。未选择网络时，Agent 保持进程禁网。只有选中网络并逐次确认后，Agent 才允许本次进程使用 DNS 和 HTTPS。详见[插件标准](../../docs/plugin-standard.md#73-硬件测评逐次确认)。

## 测什么

| 项目 | 方法 | 单次开销 |
| --- | --- | --- |
| CPU 单核 | 整数混合循环，使用 `black_box` 防止优化消除 | 可能占满一个逻辑核，计时 `seconds` 秒 |
| 内存带宽 | 两个 8 MiB 半区来回顺序拷贝，计拷贝 MiB/s | 也会占用 CPU，计时 `seconds` 秒，缓冲 16 MiB |
| 磁盘顺序读写 | 以 1 MiB 为单位顺序写，执行 `fsync`，读回并校验字节数 | 写入 `disk_mib` MiB，再读回相同容量 |
| 网络测速 | HTTPS 单连接分段测速，报告下载、上传、峰值、往返延迟和抖动 | 上传和下载各占一半预算 |

`items` 可选 `cpu`、`memory`、`disk` 和 `network`，默认只选前三项。CPU 与内存按顺序逐项执行，`seconds` 为每项计时时长，整数 1–5，默认 2。磁盘项按容量运行，`disk_mib` 为整数 16–256，默认 64。未选项目对应行状态为 `unavailable`，说明为 `not_selected`，数值为空。

## 网络测速

在服务器的「硬件测评」中选择「只测网络」，或在原有项目上勾选「网络测速」。`ip` 可选 `auto`、`4` 或 `6`。插件仅向 [Cloudflare 测速服务](https://github.com/cloudflare/speedtest) 的固定 HTTPS 端点发送请求，对方可见节点出口 IP。程序按系统解析顺序选择符合条件的公网地址，不跟随重定向。代理返回保留地址、解析失败或证书异常时会显示失败原因。报告不含节点 IP。

- 先用空请求预热，随后最多测量五次 HTTPS 往返耗时。延迟取中位数，抖动取相邻耗时差的绝对值均值。此项不要求 ICMP。
- `network_mib` 默认为 10，范围为 10–500 的整数。下载和上传各五段，第一段 1 MiB，其余四段均分该方向剩余预算。每段速率按有效负载位数除以请求耗时计算，单位为 Mbps。平均速率按完整样本的总负载和总耗时计算，峰值取最高单段速率。超时或请求失败时保留已完成的样本。
- 上传字节按交给 HTTP 客户端的测试负载计，下载字节按读取到的测试负载计。实际计费包括协议开销和可能发生的重传。结果反映节点到自动选定的 Cloudflare 边缘的单连接表现。小样本、延迟、服务限速、CPU 配额和其他业务均会影响结果。

## 临时文件与空间检查

- **节点执行。** 仅选中磁盘项时，Agent 在私有目录下创建当次临时文件，先移除文件名和当次目录，再将可读写的文件描述符作为标准输入传给降权后的插件。插件仍受禁止按路径写文件的沙箱限制。Agent 会清扫准备阶段中断留下的受控文件和目录。
- **文件校验。** 存在 `FEATHERPROBE_BENCHMARK_FD` 时，值只能为 `0`。标准输入必须是空的、已解除链接的可读写普通文件，偏移量为零。校验失败会报告 `invalid_scratch`，不会改用其他描述符或 `TMPDIR`。
- **可用空间。** Agent 在派发文件前检查空间。插件在写入前再次对打开的文件调用 `fstatvfs`，要求普通用户可用空间至少为测试容量的两倍。默认 64 MiB 需要至少 128 MiB 可用。空间不足或无法确认时跳过写入，插件分别报告 `insufficient_space` 或 `space_unknown`。检查不能预留空间，并发写入仍可能导致测试失败。
- **独立运行。** 未设置描述符变量时，插件在 `TMPDIR` 或 `/tmp` 下独占创建权限为 `0600` 的临时文件，写入前先移除文件名。移除失败会报告 `cleanup_failed`，不写入测评数据，此时可能需要手动清除空文件。文件解除链接后，最后一个描述符关闭时释放占用。
- **结果解释。** 写入计时包括 `fsync`，频繁测评会增加磁盘写入量。读回可能命中页缓存。结果只反映临时文件所在文件系统的顺序吞吐。Linux 上若 `fstatfs` 识别出 tmpfs，磁盘和综合分会注明使用内存文件系统。错误只包含类别，不暴露路径。

## 分数公式

各分项以 1000 分为基准，单项封顶 3000 分，降低 tmpfs 或大缓存对总分的影响。

- CPU 分 `cpu_score = cpu_ops / 100000`，即单核 1 亿 ops/s 为 1000 分。
- 内存分 = `memory_mib_s / 10`，即 10000 MiB/s 为 1000 分。
- 磁盘分 = `avg(disk_write_mib_s, disk_read_mib_s) / 0.5`，即平均 500 MiB/s 为 1000 分。只有一个方向可用时用该方向。

综合分 `total_score = 0.5 × CPU 分 + 0.25 × 内存分 + 0.25 × 磁盘分`。缺项（未选或测评失败、磁盘只有一个方向）时按可用项权重重新归一化计算，状态标为 `partial` 并注明「缺项已按可用项重算」。无任何可用项时综合分为空、状态 `unavailable`。

[样本报告](report.example.json)使用四项联测的模拟数据。CPU 1.2 亿 ops/s（1200 分）、内存 12000 MiB/s（1200 分）、磁盘写 600、读 1400 MiB/s（平均 1000，2000 分），综合分 `0.5×1200 + 0.25×1200 + 0.25×2000 = 1400`。报告含 18 个固定指标（`rank=0`）和最多 10 条带序号的分段速率。前九项为 `cpu_score`、`cpu_ops`、`memory_mib_s`、`disk_write_mib_s`、`disk_read_mib_s`、`total_score`、`cores`、`mem_total_mib`、`disk_file_mib`。其余九项为双向平均与峰值速率、延迟、抖动、双向字节数和 IP 版本。环境行给出逻辑核数、内存总量与临时文件实际大小（MiB，未创建时为空）。单行 JSON 加 LF 不超过 8192 字节。

## 资源预算与限频

默认安装脚本对整个 Agent 服务设置了 `CPUQuota=20%`。Linux 下插件只读本进程所在的 [cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html) 或 [v1 CPU 控制器](https://docs.kernel.org/scheduler/sched-bwc.html)，在单核分及综合分中标注本组与可见父组中最小的 CPU 配额。百分比以一个逻辑核为基准，同组进程共享该预算。路径和组名不会写入报告。非标准挂载、权限不足或未见有限配额时，报告会提示实际配额未知。分数仅供评估当前服务环境。

| 预算项 | 上限 |
| --- | --- |
| 单次时长 | CPU、内存各计时 `seconds` 秒（默认 2、最大 5），磁盘写读各一遍。磁盘操作每块前检查 55 秒软截止时间，执行器超时 60 秒 |
| CPU 线程 | 1（`cost.cpu_threads: 1`），CPU、内存两项都选时，合计计时约 `2 × seconds` 秒 |
| 内存峰值 | 地址空间声明 32 MiB（通用执行器上限 40 MiB），其中拷贝缓冲 16 MiB、磁盘块 1 MiB |
| 临时文件 | `disk_mib` MiB（默认 64、最大 256，`cost.temporary_bytes: 268435456`），写一遍读一遍，要求至少两倍可用空间 |
| 网络流量 | 未勾选为 0，选择时测试负载最高 524288000 字节，协议开销另计 |
| 限频与缓存 | 面板两次启动最小间隔 600 秒，`cache_ttl_sec: 0` 不缓存、不自动重试 |

stdout 上限 8192 字节、stderr 1024 字节。报告含测评数值、逻辑核数与内存总量，分享前请确认可以公开这些信息。**单次测量受邻居负载、宿主机抢占与缓存状态影响，结果只反映测量时刻，不代表商家承诺或长期性能。**

## 本地校验

在本目录运行。Python 校验环境见[插件标准](../../docs/plugin-standard.md)第 1 节。独立命令不会经过面板确认或节点限频。下面的实跑示例会分别执行 1 秒 CPU 和内存测试，并写入和读回 16 MiB 临时数据。

```sh
cargo fmt --check
cargo test --locked
python3 -B ../../docs/plugin-v1.1/check.py --draft plugin.draft.json --report report.example.json
cargo run --locked -- --json --disk-mib 16 --seconds 1
```

以下命令分别执行单测和联测，**每次会产生最多 10 MiB 测试负载及额外协议流量**。第二条还会写入并读回 16 MiB 临时数据。

```sh
cargo run --release --locked -- --json --items network --network-mib 10 --ip auto
cargo run --release --locked -- --json --items cpu,memory,disk,network --disk-mib 16 --seconds 1 --network-mib 10 --ip 4
```

参数错误时退出码为 2 且 stdout 为空。`--help` 含磁盘写入与网络流量的提示，`--version` 输出 `featherprobe-benchmark 0.2.0`，两者离线可用。
