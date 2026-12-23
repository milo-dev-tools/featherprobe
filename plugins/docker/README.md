# Docker 容器监控 0.1.0

在「插件商店」安装「Docker 容器监控」，在服务器页面进入插件、启用并开始检测。支持 Linux x86_64、aarch64，要求 Agent 0.5.0 及以上和 `plugin_generic_v1` 能力，只声明 `system.read` 权限。每次运行是一次性快照：两次采样间隔默认 1 秒（可选 2 秒）计算 CPU 占用，随后输出一份报告并退出，没有常驻进程。

## 为什么不连接 Docker socket

[插件标准](../../docs/plugin-standard.md)第 4.4 节明确：v1 不授予完整 Docker socket、任意文件访问或 root 命令能力。通用插件以 UID/GID 65534 运行，无网络权限时 seccomp 禁止创建 socket，Unix socket 也属于 socket，因此插件**不能**连接 `/var/run/docker.sock`；同时插件不执行任何外部命令，也不会调用 `docker` CLI。Docker socket 本身等同于宿主机 root 权限，把它交给一个只读检测插件不符合最小权限原则。

本插件只读文件系统来识别容器：

- **cgroup v2（unified）**：`/sys/fs/cgroup/system.slice/docker-<64 位十六进制 ID>.scope` 与 `/sys/fs/cgroup/docker/<ID>`。
- **cgroup v1 兼容**：`/sys/fs/cgroup/cpu,cpuacct/docker/<ID>`、`/sys/fs/cgroup/memory/docker/<ID>`、`/sys/fs/cgroup/systemd/system.slice/docker-<ID>.scope` 等控制器层级。
- **`/proc`**：`/proc/<pid>/cgroup` 作为容器枚举的兜底来源，`/proc/<pid>/stat` 只取进程短名（判断 `dockerd`/`containerd` 是否可见）和启动时间。`/var/lib/docker` 只做存在性 `stat`，不读取内容。

Docker 是否存在由三个信号判断：cgroup 下有 docker scope 或 docker 目录、`/proc` 中可见 `dockerd`/`containerd` 进程、`/var/lib/docker` 目录存在。三者全无时，汇总行 `summary` 的状态为 `unavailable`（未检测到 Docker），其余固定行数值为 `null`，进程仍以退出码 0 返回一份合规报告。

## 拿不到的字段（如实说明）

没有 Docker socket 时，以下信息**通常拿不到**，本插件不会伪造，也不会用猜测填充：

- **镜像名、容器名**：cgroup 路径里只有容器 ID，没有镜像与名称映射。
- **重启次数、创建时间、健康状态、端口映射、挂载与网络**：这些都在 Docker daemon 的状态里，只读 cgroup 无法得知。
- **已退出容器的确切状态**：cgroup 里进程数为 0 的空 scope 报告为 `empty`，它可能是已退出容器的残留 scope，也可能是刚创建尚未启动的容器；仅凭 cgroup 不能确证 `exited`，因此报告不使用该状态。
- **容器完整 ID**：为减少标识暴露，只回传前 12 位短 ID（与 `docker ps` 的短 ID 一致），完整 ID 不离开节点。

数值未知时一律填 `null`，不用 0 代替。例如内存上限为 `max`（未设置上限）或读不到时，容器行 `value` 为 `null`；主进程启动时间推算不出来时 `uptime_sec` 为 `null`。

## 报告内容

前 7 行是固定汇总行（`rank` 为 0，`id` 为 `null`），顺序不变：

| kind | 含义 | value |
| --- | --- | --- |
| `summary` | Docker 是否检测到；有异常提示时状态为 `notice`，未检测到时为 `unavailable` | 检测到为 1，未检测到为 `null` |
| `containers` | 本次采样的容器总数 | 个数 |
| `running` | 有进程的容器数 | 个数 |
| `empty` | 无进程的空 scope 数，大于 0 时状态为 `notice` | 个数 |
| `memory_total_mib` | 采样容器内存用量合计（MiB）；任一容器读不到用量时为 `null`，不报偏小的部分和 | MiB |
| `dockerd` | `dockerd`/`containerd` 进程是否可见 | 可见 1，不可见 0，`/proc` 读不到为 `null` |
| `alert` | 异常提示计数：内存用量达到上限 90% 以上的容器数 + 空 scope 数（+1 表示容器数超过采样上限被截断）；大于 0 时状态为 `notice`，无异常为 `ok` | 个数 |

`detail=full`（默认）随后按内存用量从高到低列出逐容器行（`kind=container`，`rank` 从 1 开始）：

| 字段 | 含义 |
| --- | --- |
| `id` | 容器短 ID，前 12 位 |
| `value` | 内存上限 MiB；未设置上限或未知为 `null` |
| `memory_mib` | 当前内存用量 MiB（v2 `memory.current`，v1 `memory.usage_in_bytes`） |
| `cpu_pct` | 采样间隔内的 CPU 占用，**单核满载为 100%**，多核容器可以超过 100%（v2 `cpu.stat` 的 `usage_usec` 两次差值，v1 用 `cpuacct.usage` 换算） |
| `processes` | `cgroup.procs` 中的进程数 |
| `uptime_sec` | 容器内最低 PID（通常是容器主进程）按 `/proc/<pid>/stat` 的 `starttime` 与 `/proc/uptime`（`btime` 兜底）推算的运行时长，拿不到为 `null` |
| `status` | `running`（有进程）、`notice`（有进程且内存用量达到上限 90% 以上）、`empty`（无进程）、`unavailable`（进程数读不到） |

`detail=summary` 只返回 7 行汇总，不给逐容器行。`seconds` 为两次 CPU 采样的间隔，取 1 或 2，默认 1；间隔越长 CPU 读数越平滑，报告耗时也越长。未检测到 Docker 时不做采样等待，立即返回。

[样本报告](report.example.json)使用模拟数据，对应默认参数（`seconds=1`、`detail=full`）：3 个容器，其中 1 个内存达到上限 93.75% 触发 `notice`，1 个为空 scope，`alert` 计数为 2。

## 权限、资源与隐私

- **权限**：仅 `system.read`。只读 `/sys/fs/cgroup`、`/proc/<pid>/cgroup`、`/proc/<pid>/stat`、`/proc/uptime`、`/proc/stat`，对 `/var/lib/docker` 只做存在性 `stat`。不连接 Docker socket、不执行外部命令、不联网、不写文件。
- **资源上限**：运行超时 10 秒，stdout 上限 16,384 字节，stderr 上限 1,024 字节，内存预算 16 MiB，两次启动至少间隔 60 秒，相同参数缓存 15 秒。容器采样上限 64 个（按完整 ID 排序取前 64，超出时 `alert` 计数加 1 并提示），进程扫描上限 8,192 个。报告超长时先丢弃排名靠后的容器行，始终保留 7 行汇总。
- **隐私**：只回传容器短 ID 和聚合用量。不回传完整容器 ID、进程名、PID、命令行、环境变量、用户名或文件路径。`dockerd` 可见性只在本地比对进程短名，不回传任何进程名。
- **可见性限制**：插件以 UID/GID 65534 运行。若节点开启 `hidepid` 或 cgroup 目录权限受限，可能看不到 `dockerd` 进程或部分容器，此时对应数值如实为 `null` 或计数偏低，不会推测补齐。若 Agent 本身运行在容器内，看到的是该容器视角下的 cgroup，容器清单可能只包含自身或为空。

## 本地校验

在本目录使用 Rust，Python 校验环境见[插件标准](../../docs/plugin-standard.md)第 1.1 节。

```sh
cargo fmt --check
cargo test --locked
cargo run --locked -- --json
cargo run --locked -- --json --seconds 2 --detail summary
python3 -B ../../docs/plugin-v1.1/check.py --draft plugin.draft.json --report report.example.json
```

实测报告也可以用校验器按参数核对，例如把 `--json` 输出存为 `report.json` 后运行 `check.py --draft plugin.draft.json --params '{"seconds":1,"detail":"full"}' --report report.json`。在没有 Docker 的机器上，实测输出应为 `summary` 状态 `unavailable` 的 7 行汇总且校验通过。

更新版本时同步调整 Cargo 版本、锁文件、样例、校验和展示，已发布的双架构附件可按[下载校验说明](../../docs/github-releases.md)核对。旧版本不可覆盖。
