# 安全巡检 0.2.0

在「插件商店」安装「安全巡检」，在服务器页面进入插件、启用并开始检测。支持 Linux x86_64、aarch64，要求 Agent 0.5.0 及以上和 `plugin_generic_v1` 能力。普通巡检仅声明 `system.read` 权限，只读本机文件与 `/proc`，不联网、不运行任何外部命令、不写文件。商店标识为「普通权限 · 可选高级权限」：可选的「SSH 登录失败统计」走节点本机[独立采集器](../../collectors/ssh-summary/README.md)高级通道（需 Agent 0.11.0 或更高版本、在插件商店为目标服务器安装采集器，与系统性能诊断共用），每次 TOTP 或 Telegram 确认，结果 60 秒内仅原登录会话可见，不入普通报告、不可导出或分享。普通巡检本身不因此获得日志权限。

## 检测项

| 行（kind） | 内容 | 数据来源 |
| --- | --- | --- |
| `overall` | 总体评级 ok / notice / risk / unavailable，value 为触发条件数，detail 给依据计数 | 下列各项汇总 |
| `ssh_failed` / `ssh_sources` / `ssh_top` | 窗口内 SSH 失败登录次数、独立来源数、Top 10 来源及占比 | `/var/log/auth.log`（及未压缩的 `.1`），不可读时改看 `/var/log/secure`（及 `.1`）；两族只取一族，避免重复计数 |
| `listen_total` / `listen_any` / `listen_truncated` / `listen_port` | 监听项总数、绑定 `0.0.0.0`/`::` 的数量、截断数、逐项协议/端口/绑定范围（any / loopback / specific） | `/proc/net/tcp`、`tcp6`、`udp`、`udp6`，TCP 取 LISTEN 状态，UDP 取无连接绑定，去重排序后最多列 64 项 |
| `root_processes` / `proc_total` / `proc_truncated` | root 进程数（扫描范围内）、可见进程总数、扫描是否截断 | `/proc/<pid>/status` 的 Uid 与 Name，状态扫描上限 8,192 个进程，超出时 `proc_total` 仍为实际可见总数、`proc_truncated=1` 且 root 计数为下限，排除插件自身 |
| `uid0_accounts` / `login_shell_accounts` | UID 为 0 的账户数、具登录 shell 的账户数 | `/etc/passwd`，只给计数 |
| `updates` | 待更新安全补丁：label 为 available / unavailable / unknown，value 为安全更新数（未知时为可更新总数） | `/var/lib/update-notifier/updates-available`、`/var/cache/apt` 存在性、`/etc/os-release` 发行版 |
| `firewall` | 防火墙模块状态：label 为 loaded / not_loaded / unknown | `/sys/module/nf_tables`、`ip_tables`、`ip6_tables` 与 `/proc/net/nf_conntrack` 存在性；权限不足时为 unknown，不误报 not_loaded |

参数：`hours` 整数 1–168、默认 24，是 SSH 日志统计窗口；`detail` 为 `summary`（默认）或 `full`。`summary` 时 Top 来源按网段脱敏（IPv4 给 /24、IPv6 给 /64）后聚合，插件层默认不回传完整来源 IP；`full` 时才回传完整来源地址行。两种模式都不回传用户名清单（`full` 也不给）、进程命令行、环境变量或原始日志行。监听端口只给绑定范围类别，不回传具体内网绑定地址；能通过 `/proc/<pid>/fd` 符号链接把监听 socket inode 匹配到进程时在 detail 附进程短名，无权限时不附。

报告共 13 行固定行（rank 0，顺序固定），其后穿插 `ssh_top`（最多 10 行）与 `listen_port`（最多 64 行）明细，合计最多 87 行。每行字段为 kind / rank / label（可空，最长 64）/ value（可空数值，未知为 null、不用 0 代替）/ status（ok / notice / risk / unavailable）/ detail（可空，最长 128）。输出为单行 JSON 加 LF，不超过 16,384 字节；超限时先丢弃明细行，保固定行。

## 运行约束与降级

通用插件以 UID/GID 65534 运行，受 seccomp 过滤器限制：禁止写文件，无网络权限时禁止建 socket；`system.read` 只是只读声明，不提升文件权限。因此以下情况是常态而非故障，插件一律降级为 `unavailable` 并在 detail 注明原因类别（missing / denied / error），绝不伪造数据，也不调用外部命令绕过：

- **SSH 日志通常无权读**。`/var/log/auth.log`、`/var/log/secure` 一般为 root:adm 0640，65534 读不到，`ssh_failed`、`ssh_sources` 将为 unavailable 并提示可启用高级 SSH 统计，总体评级至少 notice。journald 同样不可达，本插件不读 journald，也不解析 `/var/log/wtmp` 二进制格式（近期登录用户改为上面的账户计数）。只有日志文件对所有人可读、或管理员另行放宽权限时才能统计；放宽认证日志权限本身有隐私代价，请自行权衡。日志可读但在统计窗口内未更新时（例如已改用 journald、rsyslog 停用后留下旧文件），`ssh_failed` 至少为 notice 并在 detail 注明，此时 0 次不代表无失败登录。
- **防火墙规则无法核验**。`iptables` / `nft` 列规则需要 root，本插件只报告内核模块是否加载。loaded 不等于规则正确，not_loaded 也可能只是模块按需加载或使用外部防火墙，detail 中已注明。
- **待更新补丁只读判断**。不运行 apt/yum/dnf，不联网刷新索引；没有 update-notifier 数据时只能给 unknown / unavailable（Debian 及 RHEL 系无此数据源时即如此，detail 会说明）。可解析新旧两种英文 update-notifier 格式（`packages can be updated` 与 `updates can be applied immediately`），本地化文案无法解析时为 unknown。update-notifier 文件可能数天未刷新，detail 给出数据天数。
- **进程信息受权限与 hidepid 影响**。其他用户的 `/proc/<pid>/fd` 通常不可读，监听进程名多为空；hidepid=2 时进程总数与 root 计数只覆盖可见部分。状态不可读的进程数在 detail 注明。
- **日志读取有界**。每个日志文件最多读尾部 4MiB，压缩轮转（`.gz` 等）不读；窗口内但已轮转压缩或超出尾部范围的记录不会计入，次数为下限。只统计 sshd 的 `Failed password` 与 `Invalid user` 行（`Failed publickey` 等不计），一行计一次（无效用户的一次尝试可能同时产生两行，因此次数是日志行口径）。独立来源最多记录 16,384 个，超出时来源数为下限并在 detail 注明。传统 syslog 时间戳无年份与时区，按 `/etc/localtime` 时区与当前年份推断；ISO 8601 时间戳按其自带偏移解析。无时间戳的行无法归入窗口，不计数。

## 评级阈值

`overall` 取各条件中的最高等级，任一核心项（SSH 日志、监听端口、账户计数）不可用时至少 notice，三项全不可用时为 unavailable。

| 条件 | notice | risk |
| --- | --- | --- |
| SSH 失败登录 | ≥ 20 次且 ≥ 5 次/小时 | ≥ 100 次且 ≥ 50 次/小时 |
| 独立来源数 | ≥ 20 | ≥ 100 |
| any 绑定监听数 | ≥ 15 | ≥ 30 |
| 监听总数 | ≥ 50 | ≥ 100 |
| UID 0 账户数 | 0 个 | > 1 个 |
| 安全更新数 | > 0（仅知可更新总数时 > 0） | ≥ 10 |
| 防火墙模块 | not_loaded | — |
| SSH 日志文件窗口内未更新 | 至少 notice | — |

阈值是排查提示的经验值：对外开放 SSH 的机器失败登录长期偏高并不必然意味着入侵，应结合来源分布与登录成功记录（本插件不读成功记录）判断。

## 隐私与资源预算

回传面板的内容限于上表计数、端口与绑定类别、进程短名（仅监听关联时）和来源网段（`full` 时为完整来源 IP）。公开分享时 Hub 会隐藏 string 字段，但 `summary` 的脱敏在插件层已经完成，不依赖分享环节。相同参数缓存 60 秒，两次实际启动至少间隔 60 秒；运行上限 10 秒、16 MiB 地址空间、stdout 16,384 字节、stderr 1,024 字节。日志尾部、进程扫描、fd 扫描（合计上限 65,536 项）均为有界读取，没有常驻进程。

[样本报告](report.example.json)使用模拟数据，对应默认参数（`hours=24`、`detail=summary`），共 28 行。

## 示例

```sh
featherprobe-security --version
# featherprobe-security 0.2.0
featherprobe-security --json                       # 默认 --hours 24 --detail summary
featherprobe-security --json --hours 168 --detail full
```

`--json` 输出单行 JSON（LF 结尾）。无权读认证日志的典型降级片段（节选自 `results`）：

```json
{"kind":"ssh_failed","rank":0,"label":"24h","value":null,"status":"unavailable","detail":"auth.log:denied secure:missing · 日志不可读，可启用高级 SSH 统计（采集器逐次确认）"}
{"kind":"ssh_sources","rank":0,"label":null,"value":null,"status":"unavailable","detail":"日志不可读，无法统计来源；高级 SSH 统计只汇总失败总数"}
```

`value` 为 `null` 表示无法判断，不表示 0 次失败。完整结构见[样本报告](report.example.json)。

## 本地校验

Python 校验环境见[插件标准](../../docs/plugin-standard.md)第 1.1 节。在仓库根目录：

```sh
p=docs/plugin-v1.1
work=$(mktemp -d)
python3 -m venv "$work/venv"
py="$work/venv/bin/python"
"$py" -m pip install -r "$p/requirements.txt"
"$py" "$p/check.py" --draft plugins/security/plugin.draft.json \
  --report plugins/security/report.example.json

export PATH="$HOME/.cargo/bin:$PATH"
cargo test --offline --locked --manifest-path plugins/security/Cargo.toml
cargo run --offline --quiet --locked --manifest-path plugins/security/Cargo.toml -- \
  --json --hours 24 --detail summary > "$work/report.json"
"$py" "$p/check.py" --draft plugins/security/plugin.draft.json \
  --params '{"hours":24,"detail":"summary"}' --report "$work/report.json"
```

在本目录也可直接 `cargo fmt --check`、`cargo test --offline --locked`。以普通用户（非 root）试跑 `--json` 才能复现节点上 65534 身份的降级行为；root 试跑会读到日志与全部 fd，结果不代表线上可见范围。

构建发布件时在仓库根目录设置 Rust 的路径映射，避免将构建环境路径写入二进制。

```sh
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/plugins/security/target}"
export RUSTFLAGS="--remap-path-prefix=$CARGO_HOME=/cargo --remap-path-prefix=$CARGO_TARGET_DIR=/target --remap-path-prefix=$(pwd -P)=/featherprobe"
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
cargo build --offline --manifest-path plugins/security/Cargo.toml --release --locked --target aarch64-unknown-linux-musl --target x86_64-unknown-linux-musl
mkdir -p plugins/security/dist
cp "$CARGO_TARGET_DIR/x86_64-unknown-linux-musl/release/featherprobe-security" plugins/security/dist/featherprobe-security-linux-x86_64
cp "$CARGO_TARGET_DIR/aarch64-unknown-linux-musl/release/featherprobe-security" plugins/security/dist/featherprobe-security-linux-aarch64
```

`dist/` 与 `target/` 均不入仓（见本目录 `.gitignore` 与仓库根 `.gitignore`）。

更新版本时同步调整 Cargo 版本、锁文件、样例、校验和展示，已发布的双架构附件可按[下载校验说明](../../docs/github-releases.md)核对。旧版本不可覆盖。
