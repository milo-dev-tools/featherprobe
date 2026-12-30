# FeatherProbe 插件开发与接入标准 v1.1

**第三方投稿**　在 [featherprobe-plugins](https://github.com/milo-dev-tools/featherprobe-plugins) 使用 `tools/new.py` 创建独立 Rust 插件，按[投稿指南](https://github.com/milo-dev-tools/featherprobe-plugins/blob/main/CONTRIBUTING.md)提交源代码、测试、清单草稿和脱敏报告样本。参阅[投稿要求与审核进度](community-plugins.md)。

**插件作者从这里开始**　复制 [Rust 模板](plugin-v1.1/template/README.md)，修改[开发草稿](plugin-v1.1/template/plugin.draft.json)和[报告样本](plugin-v1.1/template/report.example.json)，按第 1 节本地校验。商店负责安装与更新。服务器页按节点展示插件图标，提供启停、卸载、运行与报告入口。

**已实现范围**　Agent 0.5.0 起支持通用执行器，可安装[系统性能诊断 0.2.0](../plugins/load/README.md)和 [HTTPS 路由跟踪工具](../plugins/trace/README.md)。0.6.0 起支持非特权 ICMP。当前[回程线路检测 0.2.0](../plugins/backtrace/README.md) 要求 Agent 0.7.0 或更高版本，支持受限节点代测。Agent 0.8.0 起从 [GitHub Releases](https://github.com/milo-dev-tools/featherprobe/releases) 直接下载签名插件，旧节点通过原面板路径获取兼容转发的文件。0.3.0、0.4.0 节点仍可按既有协议安装 [Media](plugin-store.md)。使用现有权限和声明式视图的插件只需发布签名包和目录。

| 环节 | 通用执行器 | 边界 |
|---|---|---|
| 接入 | 社区通用插件经审核、重建、签名、官方发布及上架后由面板动态登记 | 不支持从任意 URL 动态加载清单 |
| 安装 | 按版本标签获取描述、分离签名和本机架构制品 | WSS、节点安装授权、root、安全目录、受信发布公钥 |
| 运行 | `system` 或 `network` 分类，可声明 `system.read`、`network.https` 或第 4.4 节的独立权限 `network.icmp` | 单程序最多 4 MiB，地址空间最多 40 MiB。普通插件拒绝高开销权限及 `cost` |
| 高消耗运行 | Agent 0.12.0 支持官方[硬件测评 0.2.0](../plugins/benchmark/README.md) | 每次在服务器页核对资源消耗并独立确认，详见[第 7.3 节](#73-硬件测评逐次确认) |
| 展示 | 三类参数，表格、指标、状态、柱状图或折线图 | 复杂跨字段业务校验仍需专用适配器，Media 保留专用流程 |

**版本分层**　外层 `standard_version` 为字符串 `"1.1"`，内层 `manifest_version`、报告 `schema_version` 和 WSS `protocol_version` 仍为整数 `1`。插件二进制另有自己的发布版本。禁止把外层字段写入严格的 v1 清单，或向未协商能力的旧 Agent 发送扩展字段。

## 1. 开发与接入流程

### 1.1 本地试跑

在仓库根目录执行。开发机需要能读取 v4 锁文件的 Cargo、Rust 和支持 `venv` 的 Python 3.10+。多版本环境可先设置 `export PYTHON=python3.10`。首次安装校验工具的依赖后即可离线验证。节点只运行编译后的插件，不需要 Python 或 Node.js。

```sh
p=docs/plugin-v1.1
work=$(mktemp -d)
"${PYTHON:-python3}" -m venv "$work/venv"
py="$work/venv/bin/python"
"$py" -m pip install -r "$p/requirements.txt"
"$py" "$p/check.py" --draft "$p/template/plugin.draft.json" --report "$p/template/report.example.json"

cargo test --offline --locked --manifest-path "$p/template/Cargo.toml"
cargo run --offline --quiet --locked --manifest-path "$p/template/Cargo.toml" -- \
  --json --windows 15,5 > "$work/report.json"
"$py" "$p/check.py" --draft "$p/template/plugin.draft.json" \
  --params '{"windows":["15","5"]}' --report "$work/report.json"
"$py" -B -m unittest discover -s "$p"
```

上面的[教学模板](plugin-v1.1/template/plugin.draft.json)保留 `featherprobe-load` 0.1.0 的 `windows` 列表参数，用来演示单列行键和 `coverage` 校验。它只读取一次 Linux 的 `/proc/loadavg`。这里应按顺序返回 15、5 分钟两行。非 Linux 或读不到数据时，`load` 为 `null`，`status` 为 `unavailable`。调换、漏掉或重复任意一行都会导致校验失败。草稿校验不授予发布、安装或执行权限。

商店中的[系统性能诊断 0.2.0](../plugins/load/plugin.draft.json) 沿用此 ID，已改用 `seconds`（整数 1 或 2，默认 1）和 `processes`（默认 `top`，可选 `summary`）。旧参数 `windows` 只适用于模板和历史版本。新版只需 `system.read`，最低 Agent 版本为 0.5.0。

[新版报告](../plugins/load/report.example.json) 使用 `kind` 和 `rank` 作为复合行键。前 22 行固定为系统指标，`rank` 为 0，`pid` 和 `name` 均为 `null`。`top` 模式随后按占用量降序列出 `cpu_top` 和 `rss_top`，每组最多 10 行，排名从 1 开始。`summary` 跳过进程采集，不得附加排行，`visible` 和 `truncated` 两项也留空。Hub 在通用校验之后检查指标顺序、排名和每组 PID 的唯一性。

### 1.2 注册与上架

1. **作者**　在 `plugins/<slug>/` 编写源码、测试与草稿，声明参数、权限、预算、行键和视图。社区作者提交源码，由维护者补齐双架构制品和签名。开发样本与正式目录分离。
2. **审核者**　检查代码与声明是否一致，测试可执行文件、资源限制和脱敏。拒绝重复 ID、同版本替换、未知权限和未经审核的外部请求。公钥通过独立渠道预置。
3. **上架条件**　社区插件完成审核、独立构建和签名后，可从[官方发布页](github-releases.md)下载。插件在[公开目录](project-console.md#插件目录接入)上架后，面板会在下次同步时获取新版本信息。管理员也可以在商店点击「刷新目录」。
4. **运行时**　[Hub](../server/src/plugins.js) 对受信任目录应用[通用校验规则](../server/src/plugin-contract.js)，[Agent](../agent/src/plugins.rs) 按本机验证过的描述执行，[面板](../server/public/plugin-report.js) 按目录渲染。需要复杂业务约束时再写专用适配器，例如 Media 的服务与地址族组合。
5. **上线验收**　登录后检查 `GET /api/plugins`。目录 `plugins` 与可执行子集 `supported` 分开核对，再验证目标节点的架构、连接能力和清单。依次完成安装、启用、运行、停用、卸载，并检查结果和审计记录。未适配条目不得下发。

### 1.3 调用链

一个插件负责一种检测。每次调用只启动一个独立进程，输出一份 JSON 报告后退出。新平台的规则放在插件里，Agent 无需链接插件库。未安装插件的机器继续运行现有监控和终端。

```text
浏览器选择节点和参数
    ↓ 已登录的管理 API
Hub 校验权限、检查缓存、分配任务 ID
    ↓ 复用现有 WSS，发送插件 ID 和结构化参数
Agent 根据本机已启用的清单组装参数，启动受限子进程
    ↓ 读取一次 stdout，等待退出，校验报告
Hub 接收结果并按节点缓存，面板展示检测时间与结论
```

以 Media 为例，用户选择 Netflix、IPv4 和 IPv6。Agent 最终只需执行以下命令。示例展示命令行，程序中必须分别传入可执行文件路径和参数数组。

```sh
/usr/local/libexec/featherprobe/featherprobe-media --json --ip both --services netflix --timeout 8 --jobs 3
```

| 开发时需要的资料 | 用途 |
|---|---|
| [草稿 Schema](plugin-v1.1/draft.schema.json) · [发布 Schema](plugin-v1.1/plugin.schema.json) · [离线校验器](plugin-v1.1/check.py) | v1.1 描述结构、字段关联、样本和发布签名 |
| [清单格式](plugin-v1/manifest.schema.json) · [Media 清单实例](../plugins/media/manifest.json) | 定义允许的参数、权限、资源上限和各架构发布物 |
| [安装消息示例](plugin-v1/media-0.1.0.install.example.json) | Media 0.1.0 在 Linux x86_64 上从空清单到安装完成的 API 和 WSS 消息 |
| [公共报告格式](plugin-v1/report.schema.json) | 所有插件统一输出的外层对象 |
| [Media 结果格式](plugin-v1/media.report.schema.json) · [双栈报告示例](plugin-v1/media.report.example.json) | 演示如何扩展结果行，包含一条网络异常 |
| [现有插件源码](../plugins/media/src/main.rs) · [命令行测试](../plugins/media/tests/cli.rs) | 开发新插件时可参考的实际实现 |

## 2. 插件边界

| 组件 | 必须承担的工作 | 不允许的行为 |
|---|---|---|
| 插件 | 校验自身参数，完成一次检测，输出结果，释放文件与进程 | 常驻、开入站端口、自动更新、读取面板凭据、自己连接 Hub |
| Agent | 上报清单、按授权验签和安装、独立校验参数、启动和回收、上报任务状态 | 接收任意命令、任意路径或远程脚本，阻塞监控和 PTY 循环 |
| Worker / Hub | 鉴权、绑定节点、去重、限频、缓存、审计 | 把安装插件等同于授予终端权限，接受跨节点结果 |
| 面板 | 展示能力、参数、资源开销、结果来源和时间 | 执行插件返回的 HTML、脚本或未经批准的链接 |

v1 面向一次性检测。IP 信息、网络质量、媒体检测、流量快照和有界跑分均可采用此形式。高频采集继续由 Agent 处理。连续日志、交互终端和修改系统配置不纳入 v1。进程或容器列表插件只能按批准的只读字段返回数据。

## 3. 目录、命名与版本

以下是 v1.1 新插件建议目录。现有 Media 目录和 v1 的独立 `manifest.json` 无需改名。

```text
plugins/<slug>/
├── Cargo.toml、Cargo.lock、src/、tests/
├── README.md                 # 安装、参数、资源、限制和示例
├── icon.svg                  # 社区投稿可选，随同一版本审核，独立签名
├── plugin.draft.json         # 开发草稿，不含 artifacts
├── report.example.json       # 去敏的固定测试样本
├── plugin.json               # 正式描述，含 manifest.artifacts
├── plugin.json.sig           # 对正式描述原始字节的分离签名
└── dist/
    ├── featherprobe-<slug>-linux-x86_64
    └── featherprobe-<slug>-linux-aarch64
```

- 插件 ID 也是安装后的文件名，如 `featherprobe-media`。使用小写字母、数字和短横线，最长 48 字符。固定安装目录为 `/usr/local/libexec/featherprobe/`。目录和文件由管理员控制，执行用户不可写。
- 官方插件使用 Rust，提供 Linux x86_64、aarch64 静态二进制。macOS ARM64 可用于开发。运行时无需 Python、Node.js 或额外守护进程。测试工具不受此限制。
- 发布版本使用 [语义化版本](https://semver.org/lang/zh-CN/) 的稳定格式 `主.次.修订`。同一 ID 和版本的描述、签名与二进制不可替换。新增结果字段要同步更新描述和插件版本。删除必填字段、改单位、重定义状态等破坏性变更需升级报告协议并保留旧解析器。遇到不支持的版本应明确拒绝。

## 4. 清单与参数

### 4.1 v1.1 描述文件

描述文件为无 BOM 的 UTF-8 JSON，最多 32 KiB。只接受下表中的字段。所有层级拒绝重复键。描述、参数和报告中的字符串禁止控制字符、方向覆盖或隔离控制符及无效 Unicode。展示文字只按纯文本处理。所有 Schema 引用从仓库本地加载。

| 顶层字段 | 约束 |
|---|---|
| `standard_version` | 固定为 `"1.1"` |
| `manifest` | 第 4.2 节的 v1 清单。开发草稿必须省略 `artifacts`，正式发布必须包含双架构制品，单文件上限 4 MiB |
| `metadata` | 必填 `author`（1–64 字符）、`description`（1–240 字符）、`icon`（内置图标 ID）和 `min_agent_version`（稳定三段版本） |
| `cost` | 仅在包含第 4.4 节高开销权限时出现，按权限逐项填写上限 |
| `report` | 第 5.1 节的行数、唯一键、字段及可选的参数覆盖规则 |
| `views` | 第 5.2 节的声明式展示规则 |

`metadata.icon` 从 `activity`、`network`、`globe`、`cpu`、`hard-drive`、`server`、`gauge`、`puzzle` 中选取。清单内禁止外部 URL、内嵌 SVG 和脚本。通用执行器从 `0.5.0` 开始提供，实际可用性还要核对连接能力。

#### 独立图标

商店、服务器头像、运行页和公开报告使用同一套图标。官方图标位于 `server/public/plugins/<slug>/icon.svg`。社区作者可在插件根目录提交自己的 `icon.svg`，并在 PR 说明来源与分发许可。文件须通过[图标校验器](plugin-v1.1/icon_svg.py)。建议在 28 px 下检查轮廓，避免边缘细节被圆形头像裁掉。

| 项目 | 社区图标要求 |
| --- | --- |
| 文件 | 普通文件，最多 16 KiB，UTF-8 的 ASCII 子集。使用标准 SVG 命名空间和 `viewBox="0 0 64 64"` |
| 内容 | 允许分组与基本几何图形、路径、纯色和透明度。最多 128 个元素，嵌套不超过 8 层 |
| 限制 | 禁止脚本、事件、样式表、引用、动画、外部资源、文字、实体、XML 声明和注释 |

没有独立图标或图片加载失败时，使用目录指定的备用图标或清单内置键。选择 `puzzle` 可让新版面板按分类自动匹配网络、系统、媒体或测评图标，其他分类使用拼图。该扩展不改变 v1.1 描述、Agent 协议或安装包。图标由 Cloudflare 托管，节点无需下载。已发布版本的社区图标随新版本变更，详见[上架说明](community-plugins.md#发布与上架)。

### 4.2 内层清单

清单只声明数据。Agent 按已验证的本地清单执行，不能用浏览器提交的清单替换本地配置。云端维护同版本的目录副本用于生成表单。清单不包含命令模板、任意脚本、用户提供的下载地址或前端代码。

| 字段 | 规则 |
|---|---|
| id、name、version | 唯一标识、中文展示名、插件版本。与版本查询及报告逐一比对 |
| category | network、system、benchmark |
| permissions | 需要的权限集合。清单声明、节点管理员批准、运行环境实际允许三者均满足才可运行 |
| parameters | 最多 16 个具名参数，每个参数都要有明确类型、合法范围及默认值 |
| limits | 总超时上限、stdout 和 stderr 字节上限、峰值内存预算、两次启动间隔下限 |
| cache_ttl_sec | 0 表示禁止缓存，最多 86,400 秒。具体状态可缩短时效 |
| artifacts | 以平台为键，提供字节数 `bytes`、64 位小写十六进制 `sha256`。两个 Linux 包还需 128 位小写十六进制 `signature`。文件名由 ID 和平台推导 |

### 4.3 参数转换

1. 先拒绝未知键、重复键、空值、错误类型和超长输入。参数对象以 UTF-8 计最多 4 KiB。校验后补齐默认值，禁止把字符串自动转换为数字。
2. v1 允许三种类型。整数 `integer` 按十进制传递，枚举 `enum` 必须逐字匹配 choices，枚举列表 `enum_list` 必须非空、无重复且全部属于 choices，按用户顺序用英文逗号连接为一个参数。
3. 加载清单时额外检查 minimum ≤ default ≤ maximum、枚举默认值属于 choices、列表默认值为 choices 的非空子集。JSON Schema 不能单独完成这些关联检查。
4. 命令的第一个参数固定为 `--json`，随后每个键转为 `--键名`，下划线替换为短横线，值单独占一个 argv 元素。参数对顺序不影响意义。保留 help、version、json、pretty、list。v1.1 另禁用 constructor 和 prototype，补齐默认值后紧凑 JSON 仍不得超过 4 KiB。需要自定义目标的插件传预设目标 ID，由节点本地配置解析。
5. 例如 `{"services":["netflix"],"ip":"both"}` 会补全 timeout=8、jobs=3。面板、Hub、Agent 都按清单验证，插件还要独立验证 CLI。任何一层均不得调用 `sh -c` 拼接执行。

### 4.4 权限分级与资源预算

**普通权限与高级权限**　[权限分档与接入流程](plugin-permissions.md)区分普通沙箱和需要逐次授权的高级功能。v1.1 通用执行器接受本机只读、HTTPS 和受限 ICMP。Agent 0.9.0 起提供可选的 [SSH 登录失败统计](../collectors/ssh-summary/README.md)，仅向已审核的系统性能诊断 0.2.0 与安全巡检 0.2.0（Agent 0.11.0 起）开放。0.11.0 起由 Agent 在商店授权后安装固定的官方采集器。插件清单不能指定采集器、下载地址、目录、摘要或安装命令，普通插件不接收日志或新增权限。跑分、测速另按资源预算管理。请继续使用 `manifest.permissions` 声明具体能力，勿在 v1.1 清单中增加档位字段。

社区 v1.1 仅接受能在普通沙箱内完成的检测，详见[投稿指南](https://github.com/milo-dev-tools/featherprobe-plugins/blob/main/CONTRIBUTING.md)。高级权限和高消耗需求请先[提交专项审核提案](https://github.com/milo-dev-tools/featherprobe-plugins/issues/new?template=capability-review.yml)，分别说明最小访问范围和资源上限。提案不会授予权限，现阶段请仅为独立的普通检测提交源码 PR。

| 权限 | 适用场景 | 调用策略 |
|---|---|---|
| network.https | IP、媒体、AI 服务检测 | 仅访问插件内批准的 HTTPS 目标，限制跳转、超时和响应体 |
| network.icmp | IPv4 回程线路检测 | 仅限 `network` 分类，`permissions` 必须为 `["network.icmp"]`，`metadata.min_agent_version` 至少为 `0.6.0` |
| system.read | 系统、磁盘、进程统计 | 只读指定数据源，默认排除进程参数、环境变量、用户名 |
| network.bulk | 带宽测速 | 展示预计流量，手动确认，限制总字节与时长 |
| cpu.benchmark | CPU 测试 | 手动确认，限定线程、CPU 与时间预算 |
| disk.temporary | 磁盘测试 | 指定专用临时目录、文件大小及剩余空间下限，任务结束清理 |

权限清单不能隔离操作系统资源。执行器必须落实本机策略，无法满足必需限制时返回 `policy_denied`。插件默认禁用，安装后须逐台启用。终端开关与插件开关互相独立。v1 不授予完整 Docker socket、任意文件访问或 root 命令能力。

**已支持**　无权限或只有 `system.read` 为本机只读。声明 `network.https` 或 `network.icmp` 时，作者必须在 `metadata.description` 中写明外部访问目标和外发数据，发布审核者逐项检查。面板在启用或更新已启用的网络插件前展示声明并要求确认。授权管理和终端授权相互独立。

**非特权 ping**　`network.icmp` 仅允许创建 IPv4 ping 套接字（`AF_INET`、`SOCK_DGRAM`、`IPPROTO_ICMP`）。常规路径要求 Linux 的 `net.ipv4.ping_group_range` 覆盖插件运行组，root 启动的 Agent 会降权至 GID 65534。目标地址由插件限制，发布时需审核预设列表。回程插件按 `target` 和 `hop` 组成唯一行键，`line` 仅表示该中间跳识别出的网络，面板按目标汇总。

**受限节点的 ICMP 代测**　Agent 0.7.0 为 `featherprobe-backtrace` 0.2.0 提供额外的本机策略。插件发布者不能仅凭 `network.icmp` 或一份有效签名取得该能力。

1. 仅在内核组范围明确排除 65534、本机允许安装和管理插件、Agent 以 root 通过 WSS 连接时考虑代测。设置 `FEATHERPROBE_ICMP_BROKER=0` 可退出。常规启动检查照常执行，Agent 还要匹配插件 ID、版本、单独声明的 `network.icmp` 和[受审版本的描述摘要](../agent/src/plugins/icmp.rs)。每次更换发布版本都要复审可执行文件、固定目标表和预算，并更新 Agent 的允许列表。
2. Agent 从本机编译的[固定目标表](../plugins/backtrace/src/targets.rs)解析所选 ID，独立拒绝地址、重复目标和多余字段。每次限 13 个目标，每个最多 30 跳，每跳一次空载荷 IPv4 Echo，每跳超时 100–800 毫秒。同时最多 3 个目标，沿用 150 秒总超时与 60 秒启动间隔。断线、取消和超时均停止代测。Agent 缺少权限时返回 `unavailable`，不尝试修改系统设置。
3. 代测时插件使用禁网过滤器，保留降权和 `no_new_privs`。Agent 不向插件交付套接字或命令接口。它设置 `FEATHERPROBE_ICMP_INPUT=1`，仅通过标准输入单向写入最多 64 KiB 的 JSON 数组，每项包含 `target`、`hop`、`address`、`rtt_ms`、`status`。插件核对目标、顺序、跳数与终止条件，离线补全 AS 和线路。对外任务协议和报告格式不变。

**高开销插件**　下列任一权限将任务升为高开销。仅允许官方签名的 `featherprobe-benchmark` 在 `benchmark` 分类采用审核过的配置。0.1.0 包含 `cpu.benchmark`、`disk.temporary`、`system.read`。0.2.0 额外包含 `network.bulk`，要求 Agent 0.12.0。该升级需要在更新时显式确认新增权限，面板向管理接口提交 `{"action":"update","approved_permissions":["network.bulk"]}`。Hub 与 Agent 同时校验。其他高开销组合和社区高开销投稿仍被拒绝。

| 高开销权限 | 必填的 `cost` 字段 | 强制上限 |
|---|---|---|
| `network.bulk` | `network_bytes` | 仅硬件测评 0.2.0，最高 524288000 字节测试负载，协议开销另计 |
| `disk.temporary` | `temporary_bytes` | 临时文件合计占用字节数 |
| `cpu.benchmark` | `cpu_threads` | 本版固定为 1，禁止创建其他线程和进程 |

预算必须是正整数，按权限一一对应。高开销任务要求 `cache_ttl_sec=0`，不得定时触发、自动重试或复用确认。启动前展示节点、插件版本、参数、时长和预算。Hub 签发短时、一次性确认凭据，绑定会话、节点、版本、描述摘要、规范参数和预算，派发前原子消费。任一项变化需重新确认。Agent 仍须独立检查本机授权和限制。升级扩大权限或提高预算时，必须重新授权后才能执行。

## 5. 命令行与报告

| 调用 | 标准输出 |
|---|---|
| `--version` | 一行 `featherprobe-media 0.1.0`，替换为本插件 ID 与版本 |
| `--help` | 供人阅读的参数、默认值、限制、示例 |
| `--json` | 一行 UTF-8 JSON 对象，以 LF 结束，无颜色、进度条、调试前缀或额外文档 |
| `--list`、`--pretty` | 可选。前者输出子项 ID 数组，后者用于人工调试 |

版本、帮助和子项列表查询必须离线可用。普通检测不从 stdin 接收用户输入。受控 ICMP 代测与磁盘测评使用第 4.4、7.3 节规定的专用输入。诊断信息写 stderr，禁止输出令牌、认证头、Cookie、原始响应体或本机环境。

| 退出码 | v1.1 执行器应如何处理 |
|---|---|
| 0 | 校验报告后才判定任务成功。检测结果可以全部失败 |
| 1 | 插件内部错误，记录 plugin_failed |
| 2 | 参数错误，记录 invalid_params |
| 其他非零或信号退出 | 记录 plugin_failed 和退出原因。若由执行器主动结束，优先使用对应超时、取消或超限原因 |

**兼容行为**　通用执行器拒绝重复键和非单行 LF 报告。原 Media 专用执行路径中，执行前的参数错误为 `invalid_params`，程序非零退出（包括 2）统一记为 `plugin_failed`。

报告固定包含 `schema_version`、`plugin`、`version`、`checked_at_ms`、`duration_ms`、`results`。开始时间使用 Unix 毫秒，耗时使用单调时钟。结果为对象数组，最多 512 条。空数组只用于有明确含义的场景，例如没有运行中的容器。

每个插件必须说明每行的唯一键、字段类型、单位、可空条件和状态枚举。数值直接返回数字，字段名用 `_ms`、`_bytes`、`_pct` 等后缀表示单位。未知数值填 null，不能用零代替。禁止 NaN、Infinity 和重复 JSON 键。

**Media 的判定示例**　每个请求的 `(service, ip_version)` 必须恰好出现一次。IPv4 正常、IPv6 无可用解析时，进程返回 0，两行分别为 `reachable` 和 `network_error`。另外两种状态为 `restricted`、`unknown`。页面可达不能推导出会员可用、完整片库或实际播放成功。地区提示必须同时显示来源。缺行、重复行、额外服务或伪造插件 ID 均按 `invalid_report` 处理。

### 5.1 v1.1 结果行

先校验公共报告，要求顶层恰好是上述六个字段，插件 ID 和版本均须匹配任务。再按 `report` 校验 `results`。现有 Media 使用专用解析器，Hub 同样拒绝额外顶层字段和未知行字段。

- `min_rows` 与 `max_rows` 给出闭区间，满足 `0 ≤ min_rows ≤ max_rows ≤ 512` 且上限至少为 1。
- `fields` 定义 1–32 列。每行必须且只能包含所有声明的列。每列有 `type`、`label`，可选 `nullable` 默认 `false`。只有显式允许时能填 `null`。数值须有限，绝对值不超过 9,007,199,254,740,991。
- `row_key` 指定 1–4 个非可空的整数、枚举或字符串字段，组合值在整份报告中唯一。字段名为小写字母开头的 1–32 位小写字母、数字或下划线，排除 `constructor` 与 `prototype`。
- 可选 `coverage` 把一个 `enum_list` 参数和单列行键绑定。按补齐后的列表顺序逐项返回，禁止增减或重排。整数键对应无前导零的非负十进制选项，其他键逐字匹配。行数范围要能容纳任意合法选择。无此声明时只检查行数、类型、取值与唯一性，跨字段业务规则由专用适配器检查。

| 字段类型 | 附加约束 |
|---|---|
| `integer`、`number` | 必填闭区间 `minimum`、`maximum`，前者不大于后者。整数使用整数字面量。单位可选 `ms`、`s`、`min`、`bytes`、`pct`、`count` |
| `enum` | `choices` 中 1–64 个唯一值，沿用 v1 枚举令牌格式 |
| `string` | 必填 `max_length`，1–256 个 Unicode 码点 |
| `boolean` | 仅接受 JSON 布尔值 |

### 5.2 v1.1 声明式视图

`views` 允许 1–8 个不重复的视图，至少一张表。所有引用必须在 `fields` 中声明。构建时可用离线工具检查声明。浏览器只读取已验证的目录定义，报告不能改变布局或提供可执行内容。

| `type` | 规则 |
|---|---|
| `table` | `columns` 按展示顺序列出不重复的字段，用 `label` 和单位作列头 |
| `metric` | `field` 引用数值列，按行键逐项展示，禁止隐式求和或平均 |
| `status` | `field` 引用枚举列，`positive`、`negative` 均为非空且互斥的枚举子集。其余值显示为中性，状态同时显示文字 |
| `chart` | `style` 为 `bar` 或 `line`，`x` 为单列行键，`y` 为数值列。保持结果顺序，缺失值留空，折线在缺失处断开 |

空值显示「暂无数据」，不绘制成零。缺少某种图形组件时可回退到已验证的表格。字段越界、键冲突、未声明字段或视图引用无效时，拒绝对应报告或描述。禁止用原始 HTML、动态模板或远程资源降级展示。

**报告和分享页的展示约定**

- 行标题优先使用读者能理解的检测项名称。例如，[IP 质量](../plugins/ipquality/README.md#报告怎么读)的 `summary` 行显示为「IP 质量综合评估」。仅在复合行键中隐藏恒为 0 的占位 `rank`。保留单独用作行键的 `rank`、实际排名和分数等读数，包括 0 分。
- 常用状态 `ok`、`notice`、`risk`、`unavailable` 分别显示为「正常」「需要关注」「高风险」「暂无数据」。已声明但没有对应文案的枚举值按纯文本展示。状态文字不改变签名视图中的 `positive`、`negative` 或通知规则。
- 结论应说明触发原因。分享页只使用[公开快照](#81-报告分享)中的可见字段，不能还原隐藏的地址或说明。展示规则不改变原始 JSON、行键校验或签名，无需新增清单字段。

## 6. 运行、调度与回收

**通知、定时和告警规则**　支持该功能的面板由 Hub 负责调度和投递。[接入说明及接口](plugin-automation.md)适用于已验证的普通报告。插件继续使用 v1.1 描述、状态视图和数值字段，禁止自行增加通知渠道、回调地址、定时表达式或请求面板密钥。普通检测可由用户逐节点选择定时运行。高消耗测评只能手动确认后执行，高级权限结果不参与通用通知。

以下为执行器要求。当前 Linux Agent 以 root 启动时把插件降权到 UID/GID 65534，以普通用户启动时沿用服务身份。通用插件另受 [seccomp 过滤器](../agent/src/plugins/restrict.rs)限制，禁止监听、常见文件修改、脱离进程组等操作。无网络权限时禁止创建网络套接字。无法启用限制时拒绝执行。过滤器无法限定所有文件读取路径或 HTTPS 域名，发布前仍需审查插件源码和构建来源。

- **隔离**　Agent 在独立任务中用固定绝对路径直接启动进程，关闭继承的文件描述符，默认将 stdin 接到空设备，ICMP 代测时改接只读管道，硬件测评的磁盘项改接单个匿名文件，清空环境并显式加入所需变量。使用低权限专用身份。Agent 本身以 root 运行时也不能让普通插件继承该权限。
- **并发**　每台节点默认同时只运行一个插件任务，其他任务返回 `busy`。插件内部可有受限并发。执行期间应持续转发终端和监控数据。采集间隔选择 2 秒或 5 秒时均不得触发插件。
- **超时**　以本机策略与清单上限的较小值为硬限制。Media 的执行预算为 `ceil(服务数 × 地址族数 ÷ jobs) × timeout + 15` 秒，默认全量为 71 秒。最慢合法组合为 315 秒。Hub 的回执截止时间另加 5 秒，不能增加插件运行时间。若预算超出节点策略，提示减少检测项或缩短单项超时。
- **输出**　并行、限长读取两个管道。stdout 上限 64 KiB，stderr 上限 4 KiB，均按原始字节计。任一超限终止整个任务，丢弃不完整报告。未经清洗的 stderr 不回传浏览器。
- **回收**　为每个任务创建独立进程组。Agent 在取消、超时、超限或连接断开时立即强制结束本组进程并回收。清理临时文件。服务重启不自动恢复上一次高成本检测。
- **资源预算**　现有 [安装脚本](../install.sh) 设置整个 Agent 服务 MemoryMax=64M、CPUQuota=20%。Media 的地址空间上限为 40 MiB，独立于 systemd 的服务内存限制。上线前需在 Linux 实测 Agent、终端和插件同时运行时的合计峰值。资源不足时先降低 jobs 或拒绝运行，不能默认放宽主服务限制。

## 7. Agent 与 Hub 的任务协议

旧 Agent 没有声明 `plugins_v1` 时，面板显示「需升级 Agent」。不通过命令终端代为执行。管理、运行和取消的 POST 都要求已登录且 `Origin` 与面板同源。管理和运行的整个 JSON 请求体分别最多 4,096 字节，包含参数外的字段。

1. Agent 在现有 hello 中携带 `arch`、包含 `plugins_v1` 的 `capabilities` 和 `plugins` 数组。每项包含 `id`、`version`、`schema_version`、`enabled`，通用插件另含第 7.2 节的描述摘要。变化时发送 `plugins_updated`，内容为完整列表。
2. 管理员调用 `POST /api/servers/{id}/plugin-runs`，提交 plugin、params 和可选 refresh。Hub 校验登录、同源请求、节点权限和本机上报的能力。缓存命中返回 200。新任务返回 202 和 Hub 生成的唯一 run_id。相同请求正在执行时返回已有任务。硬件测评使用第 7.3 节的两步确认，禁止复用正在执行的任务。
3. 使用现有 WSS 文本消息。以下示例中的 ID 仅用于说明。Hub 根据绑定的 Agent 连接确定服务器身份，不采信结果中的自报节点 ID。

```json
{"type":"plugin_run","protocol_version":1,"run_id":"run_demo_001","plugin":"featherprobe-media","version":"0.1.0","params":{"ip":"both","services":["netflix"],"timeout":8,"jobs":3},"timeout_sec":23}
```

| 消息 | 方向 | 必填内容（除 type、protocol_version、run_id） |
|---|---|---|
| plugin_run | Hub → Agent | plugin、version、params、timeout_sec |
| plugin_started | Agent → Hub | plugin、version |
| plugin_result | Agent → Hub | report，嵌入第 5 节报告对象 |
| plugin_error | Agent → Hub | code、可公开的简短 message |
| plugin_cancel | Hub → Agent | 无 |

4. 任务流转为 `pending → running → succeeded`。拒绝、执行失败、超时或取消可以从任一未完成状态进入 `failed / timed_out / cancelled`。只有首次合法终态生效。Hub 先登记再派发，保存节点、连接标识、run_id、版本、规范参数、截止时间和状态，休眠后仍能恢复。超时检查复用 Hub 的统一调度。
5. 同一连接收到重复 run_id 时不得再启动进程。Hub 不向新连接自动重放旧任务。拒绝其他节点、旧连接、版本不符及已过期任务的回包。断线后将未完成任务记作失败，允许人工重试。
6. 浏览器轮询 `GET /api/servers/{id}/plugin-runs/{run_id}`，取消使用 `POST /api/servers/{id}/plugin-runs/{run_id}/cancel`。节点清单变化使用 `plugins_updated` 推送。按插件读取 `GET /api/servers/{id}/plugin-runs?plugin={plugin_id}` 返回 `latest`、`previous`。当最新任务尚未成功时，后者可包含同插件的上一次成功记录，否则为 `null`。省略筛选项时默认 Media。所有操作都要验证节点归属。
7. 稳定错误码包括 `not_installed`、`disabled`、`offline`、`unsupported_version`、`invalid_params`、`policy_denied`、`busy`、`rate_limited`、`timeout`、`cancelled`、`output_limit`、`invalid_report` 和 `plugin_failed`。UI 按 code 处理，不能依赖 message 文案。

### 7.1 节点管理协议

[安装消息示例](plugin-v1/media-0.1.0.install.example.json) 按顺序列出一次成功安装的消息片段。示例外层的字段名用于标注来源，实际协议只发送各字段内的对象。

| 能力 | 行为和条件 |
|---|---|
| `plugins_v1` | Agent 0.2.0 起支持上报清单、执行已启用的兼容插件 |
| `plugin_manage_v1` | 依赖 `plugins_v1`。Agent 0.2.1 起支持启动、停用、卸载。旧 `.media-managed` 文件只授权这三项 |
| `plugin_install_v1` | 同时依赖以上两项。Agent 0.3.0 起支持按签名安装或更新。需节点显式配置 `FEATHERPROBE_PLUGIN_INSTALL=1`、root 身份、安全目录及 WSS 连接 |
| `plugin_benchmark_v1` | Agent 0.10.0 起，须同时具备通用插件能力、root 服务用户及 WSS。仅接受本连接 hello 协商的能力 |

Hub 只使用当前连接的 `hello.arch` 选择 `linux-x86_64` 或 `linux-aarch64`。重连后等待新清单，`plugins_updated` 不能改变下载架构。Hub 在返回给浏览器的非当前版本条目中补充 `update_available`。严格低于商店版本的有效三段版本号得到 `true`，高于商店版本或未知版本得到 `false`，无法解析的版本用空字符串表示。当前版保留原四个字段。

登录后同源提交 `POST /api/servers/{id}/plugins/{plugin_id}/manage`，请求体为 JSON。内置 ID 包括 `featherprobe-media`、`featherprobe-load`、`featherprobe-trace` 和 `featherprobe-backtrace`。社区插件以面板验签登记的清单为准。每次只能管理一个节点。浏览器不能指定架构、下载地址、路径、目标版本、摘要、签名或命令。

| 请求体 | 条件及成功状态 | Hub 等待上限 |
|---|---|---|
| `{"action":"install"}` | 节点未安装，成功后版本为目标版本且 `enabled=false` | 60 秒 |
| `{"action":"update"}` | 已安装且版本低于目标版本，成功后保留请求前的 `enabled` | 60 秒 |
| `{"action":"enable"}` | 已安装当前兼容版本，打开执行位 | 12 秒 |
| `{"action":"disable"}` | 已安装当前兼容版本，关闭执行位 | 12 秒 |
| `{"action":"uninstall","confirm":true}` | 已安装当前兼容版本且确认卸载，成功后清单不含该插件 | 12 秒 |

1. Hub 在 SQLite 记录节点、连接、请求 ID、插件、目标版本、操作、时间和状态。下载任务还记录平台及预期摘要，更新另存旧版本与启停状态。管理和检测共用每节点一个任务的限制。HTTP 202 和 `status=pending` 只表示已受理。
2. Hub 下发 `plugin_manage`，含 `protocol_version=1`、`request_id`、`plugin`、`version` 和 `action`。仅安装或更新追加 `release` 对象，字段为 `sha256`、`bytes`、`signature`，由 Hub 读取随 Worker 打包的清单。下载地址由节点根据本地配置推导。
3. Agent 回复 `plugin_managed`，含协议版本、请求 ID、插件 ID、`version`、动作、布尔值 `ok`、失败时的 `code` 和完整的 `capabilities`、`plugins`。Hub 核对节点、连接、请求、动作、期限和清单。成功回执与目标状态不符时记为 `invalid_report`。合法回执触发浏览器的 `plugins_updated` 事件，清单变化使该插件的检测缓存失效。
4. 用 `GET /api/servers/{id}/plugins/{plugin_id}/manage/{request_id}` 查询 `pending`、`succeeded` 或 `failed`。连接中断、操作超时后先核对节点状态，不自动重放命令。管理记录和检测报告独立查询，管理动作不占用检测的最小间隔。

常见拒绝码包括 `management_disabled`、`install_disabled`、`confirmation_required`、`unsupported_arch`、`already_installed`、`already_current` 和 `unsupported_version`。下载、文件校验及写入错误分别为 `download_failed`、`verification_failed`、`install_failed`。其他错误沿用第 7 节的通用错误码。

### 7.2 通用执行器协商与下发（Agent 0.5.0 起）

1. Agent 在 `hello.capabilities` 中声明 `plugin_generic_v1` 和 `plugins_v1`。通用安装、更新、启停和卸载都还需 `plugin_manage_v1` 和 `plugin_install_v1`，旧 `.media-managed` 授权只对 Media 生效。已启用的插件可在撤销安装授权后继续运行。Hub 只有在自身支持、该连接已声明能力且版本达到 `metadata.min_agent_version` 时才能使用通用路径。各版本段按整数比较。重连重新协商，未完成清单同步返回 `inventory_pending`。
2. Hub 对通用插件的 `plugin_manage` 和 `plugin_run` 额外发送顶层 `descriptor_sha256`，值为完整 `plugin.json` 原始字节的小写十六进制 SHA-256。仅安装和更新保留第 7.1 节的 `release` 对象，必须匹配该描述中本机架构的记录。更新校验目标描述，其他操作校验当前描述。不得透传任意远程地址、路径或 argv。
3. Agent 按第 9 节的固定版本路径获取并验证发布件，按 ID 保存已验证的描述和摘要。通用插件清单条目在原四个字段外增加 `descriptor_sha256`。Hub 对每个 ID 只接受一条记录，核对受信任目录及版本。清单缺失时显示「待上报」，不得推断未安装。离线时只显示带时间的历史清单。
4. 运行时 Agent 核对本机已启用版本、摘要、权限与预算，按第 4.3 节生成 argv。通用任务采用 `limits.timeout_sec`，超过本机策略时拒绝。Agent 与 Hub 各自校验第 5 节报告。缓存必须绑定描述摘要。操作仅在成功回执和最新清单一致后完成。
5. 未协商时仅走已有专用适配器的原协议，不能增加扩展字段。无可用适配器返回 `unsupported_version`，签名或摘要不一致返回 `verification_failed`，不可自动改用终端、脚本或未验证的旧版本。

### 7.3 硬件测评逐次确认

仅在所选节点已安装、已启用、上报能力且版本和签名描述摘要一致时允许申请。每次都由登录后的浏览器同源调用 `POST /api/servers/{id}/plugin-runs`。下列步骤只适用于硬件测评。

1. 发送 `{"plugin":"featherprobe-benchmark","params":{"items":["cpu","memory","disk"],"seconds":2,"disk_mib":64,"network_mib":10,"ip":"auto"},"confirmation":"prepare"}`。成功返回 HTTP 200，含 `server_id`、`server_name`、`plugin`、`version`、`descriptor_sha256`、规范化 `params`、实际 `budget`、随机 `confirmation_id` 和 Unix 秒 `expires_at`。此操作不会启动任务。
2. 面板核对返回值，展示节点、版本、CPU 和内存各自的高负载时长、磁盘写入与读回量、最低可用空间、网络测试负载与 IP 版本、超时与冷却。可用时间最多 60 秒。用户点击「仅运行这一次」后，提交 `plugin`、相同的 `params`、`confirmation_id` 和 `confirm:true`。用户取消时只提交 `plugin`、`confirmation_id` 和 `confirm:false`。
3. Hub 重新核验会话、当前连接、清单、启停状态、节点名、版本、摘要、参数和预算，使用 SQLite 的 `DELETE … RETURNING` 一次性消费确认。重新申请、更新清单、断线或登出会使旧确认失效。禁止批量、后台自动运行、缓存复用和自动重试。任务被受理后返回 HTTP 202，按第 7 节查询或取消。只读历史保留 7 天。
4. Hub 向 Agent 发送 `plugin_run`，除正常字段外增加 `benchmark` 对象，默认示例为 `{"confirmed":true,"cpu_threads":1,"temporary_bytes":67108864,"network_bytes":0,"expires_at":1800000000}`。实际有效期取自本次确认的 Unix 秒时间戳，运行 ID 为新 UUID。确认 ID 不进入 WSS、报告、审计或 URL。Agent 信任已配置的 WSS 面板做用户确认，同时独立复核启用状态、签名、规范参数、时限、实际字节数与冷却。请保持面板和节点时钟同步。
5. CPU、内存各可选 1–5 秒，默认各 2 秒。单线程、32 MiB 地址空间、60 秒总超时，同一节点两次启动至少间隔 600 秒。磁盘默认 64 MiB，可选 16–256 MiB。未选择磁盘时 `temporary_bytes=0`，不创建测评文件。超时、取消、空间不足和失败任务均不自动重试。

**网络预算**　0.1.0 保持禁网，确认对象中无 `network_bytes`。0.2.0 默认也禁网并要求该字段为 0。单测可提交 `{"items":["network"],"network_mib":10,"ip":"auto"}`，联测则把 `network` 加入原项目列表。选择网络后，`network_bytes` 必须等于 `network_mib × 1048576`。默认 10 MiB，可选 10–500 MiB，上传和下载各一半，协议开销另计。`ip` 限 `auto`、`4`、`6`。插件按固定 Cloudflare HTTPS 地址测速，不接受用户输入的 URL，也不使用 ICMP。网络结果不计入硬件分，详见[测量方法](../plugins/benchmark/README.md#网络测速)。

**磁盘隔离**　[Agent](../agent/src/plugins/benchmark.rs) 在 root 私有目录 `/var/lib/featherprobe-benchmark` 内独占创建本次 `run` 目录及单个文件。可用空间必须达到本次写入量的两倍。Agent 在交付前移除文件名并删除空目录，插件仅经 `FEATHERPROBE_BENCHMARK_FD=0` 使用该文件。插件写入前再次确认空间。Linux [文件大小限制](https://man7.org/linux/man-pages/man2/getrlimit.2.html)设为本次批准值，普通插件的路径写入限制继续生效。[最后一个文件描述符关闭时](https://man7.org/linux/man-pages/man2/unlink.2.html)释放匿名文件。Agent 启动及下次磁盘任务前仅清理已知位置的私有单链接普通文件和空目录，遇到异常链接或清理失败即拒绝使用该目录。

`benchmark_unsupported` 表示缺少节点能力。`confirmation_required`、`confirmation_expired`、`confirmation_invalid` 需要重新发起确认。`insufficient_space`、`scratch_unavailable`、`scratch_cleanup_failed` 分别表示空间不足、临时存储不可用、清理失败。安装脚本的服务配额依然适用，测评结果应结合 CPU 限额、文件系统与缓存解释。

在 `server/` 执行 `npm run test:benchmark`，使用一次性测试签名、隔离 Worker、模拟节点和浏览器验证上述流程。浏览器部分需 Chrome 和 `playwright-core`。Linux 测试说明见 [Agent 文档](../agent/README.md#硬件测评回归测试)。

### 7.4 分地区测速的社区下载

仅审核过的 [`featherprobe-regionspeed` 0.2.0](../plugins/regionspeed/README.md#社区下载) 描述在 `manifest.limits` 同时声明 `min_interval_sec: 600` 和 `community_min_interval_sec: 0`。其他版本和插件不能声明后一个字段。Hub 和 Agent 各自检查描述及参数。单个插件任务只接收一个受支持的社区地区、方向为 `download`、地址族为 `auto` 或 `4` 的合法任务可立即重测。

面板支持一次选择香港、英国、美国、芬兰中的多个地区。运行前按每地 10–100 MiB 展示分项和合计预算，一次确认后按勾选顺序串行执行。每个地区都要单独向 Hub 申请与实际参数匹配的一次性授权，不复用上个地区的授权。同一台被测服务器仍只执行一个任务。社区下载不受常规测速的启动间隔限制，也不改变上一次常规测速的时间。调度服务按地区空位和额度即时分配，满载返回 `node_busy`，没有自动重试或跨区调度。

## 8. 缓存、审计和分享

**当前缓存**　Hub 按服务器、当前连接、插件 ID、插件版本、报告协议和补齐默认值的参数匹配缓存。通用插件额外绑定描述摘要，按 `cache_ttl_sec` 控制复用时间。参数键按清单顺序规范化，列表保留用户顺序。重连或该插件的清单状态变化使旧缓存失效。当前没有出口 IP 指纹，同一连接下出口变化后应手动刷新。

Media 成功报告最多缓存 24 小时。含 `unknown` 或 `network_error` 时整份报告最多缓存 5 分钟。刷新可跳过成功缓存，仍会复用同一活动请求，也受最小启动间隔限制。任务失败不会覆盖上一次成功报告，面板应标示历史时间。缓存过期只影响能否复用。

| 数据 | 内容与访问范围 | 保留 |
|---|---|---|
| Hub 任务记录 | 管理与执行状态、实际请求 ID、规范参数和检测报告，按节点和插件查询 | 从创建起 7 天，删除节点时清理 |
| [操作审计](audit.md) | 操作者、节点、操作、插件与版本、结果、原因和耗时。独立随机关联码串联受理与结束，排除实际请求 ID、原始参数、报告及凭据。测评确认仅另记项目、每项秒数和磁盘 MiB | 面板保留 30 天，删除节点不清除已有审计 |
| 私有 R2 审计归档 | 默认关闭。启用后将含完整来源 IP 的审计记录加密归档。范围限审计记录，排除插件报告 | 由存储桶生命周期控制，暂停归档或面板清理不会删除旧对象 |

命中缓存或复用任务无需重复记录新执行。禁止按每个检测子项写入审计。v1.1 高开销任务还应留下批准、拒绝或过期的审计结果，不存确认凭据。禁止把账号、密钥、原始响应、环境变量放进参数或结果。

### 8.1 报告分享

插件报告默认私有。管理员可为最近 7 天内与当前目录版本一致的成功报告创建[限时只读快照](plugin-store.md#分享检测报告)。此功能在面板与 Hub 完成，无需改动 Agent、插件二进制、签名描述或传输协议。

**字段审核**

- Hub 从 `plugin_runs` 读取报告，复查服务器、插件、版本、协议、描述摘要、参数和结果。浏览器只指定任务和分享选项，不能提交报告正文或替换视图。
- 公开授权独立于 `views`。Media 采用固定公开列，未识别的原因码清空。通用插件按插件 ID、结果协议版本、列名全集及类型匹配[内置审核表](../server/src/report-shares.js)。系统性能诊断、路由跟踪和回程线路检测已完成字段审核。
- `featherprobe-load` 的两个版本共用 `schema_version: 1`，分享时还须区分插件版本。0.2.0 的公开快照只保留固定的 22 行指标，Hub 在写入前移除两组进程排行，包括 PID、名称和占用量。允许显示文本也不会公开这些行。登录后导出的原始 JSON 仍包含本次实际采集的排行。
- 新插件或列集变更时，管理员须逐次核对字段。Hub 要求 `reviewed_fields` 与已验证的描述字段名集合完全一致。缺少确认、少列、多列或重复均拒绝。审核仅适用于本次分享，不能写入永久白名单。
- 未授权显示文本时，Hub 在保存快照前将所有非空 `string` 值替换为「已隐藏」。已审核且经过格式验证的回程 AS 登记地两字母代码可展示。枚举、数值及布尔结果保留，首次接入应检查这些字段是否会暴露身份或内部信息。不要在公开结果或描述中放入密钥、路径、进程明细或原始错误。
- 公开响应只保留展示所需的插件名称、ID、版本、通用结果定义和视图、审核后的结果行、时间及隐藏信息。排除节点元数据、任务号、执行参数值、连接、下载包、鉴权和审计数据。公开页将字段和值按纯文本处理。即使隐藏后的行键相同也按原顺序保留独立记录。

**接口与生命周期**

| 接口 | 用法 |
|---|---|
| `GET /api/servers/{id}/plugin-shares?plugin={plugin_id}` | 登录后列出有效链接、`needs_review` 和 `text_fields`。不传插件时列出该节点全部有效链接 |
| `POST /api/servers/{id}/plugin-shares?plugin={plugin_id}` | 登录后提交 `run_id`、`hours`（1、24、168）、`include_text` 和需要时的 `reviewed_fields`，成功返回 201 |
| `DELETE /api/servers/{id}/plugin-shares/{share_id}?plugin={plugin_id}` | 登录后撤销匹配节点、插件与分享 ID 的快照 |
| `POST /api/public/plugin-report` | 仅提交 `{"token":"…"}`，不使用管理员 Cookie。无效、过期与撤销统一返回 404 |

分享链接形如 `/share#<token>`。页面通过同源请求正文提交访问码，响应禁止缓存和索引。Hub SQLite 保存快照与随机分享 ID，使用当前 `SESSION_SECRET` 生成访问码。更换密钥后旧链接失效，管理员可从有效列表重新复制。创建和撤销进入操作审计，审计排除访问码与报告正文，匿名阅读不会写入操作日志。

单份快照上限 256 KiB，单节点单插件最多 10 条有效链接，面板合计 200 条。有效期从创建时算起，独立于源任务的缓存和历史清理。读请求即时检查到期时间，Hub 闹钟回收过期快照。删除节点时同步清理，卸载插件后仍可通过分享卡片页管理链接。

## 9. 发布、升级和卸载

### 发布包与签名

[Media 清单](../plugins/media/manifest.json)包含两个 Linux 平台各自的 Ed25519 签名。v1.1 沿用以下制品签名格式。签名绑定发布物的身份和内容，覆盖范围限于下列字段。字段用 UTF-8 编码，各行以单个 LF 结束，最后一行也要有 LF。尖括号表示需替换的字段。

```text
featherprobe-release-v1
<插件 ID>
<稳定版本>
<报告 schema_version>
<平台>
<十进制字节数>
<小写十六进制 SHA-256>
```

Media 的插件 ID 为 `featherprobe-media`，报告版本为整数 `1`，平台为 `linux-x86_64` 或 `linux-aarch64`。版本采用 `x.y.z`，每段 1 至 9 位十进制数字，除单个零外不得有前导零。Agent 0.3.0 接受的 Media 版本从 0.1.0 起，发布物最大 4 MiB。参数、权限和运行策略仍由节点白名单约束。

下载后按架构核对字节数、文件摘要，并使用 [Media 公钥](../plugins/media/release-key.hex)验证对应签名。详见 [Media 下载校验](../plugins/media/README.md#下载校验)。

### v1.1 发布描述与验签

1. `manifest.artifacts` 包含 Linux x86_64 和 aarch64 两个架构的字节数、SHA-256 和逐平台签名。`macos-aarch64` 仅供开发。
2. 描述文件 `plugin.json` 的原始字节必须与签名时一致。验签前不得重新格式化、排序或更改换行。文件内不含自身签名。
3. 用[通用公钥](../plugins/generic-release-key.hex)验证 `UTF8("featherprobe-plugin-v1.1\n") || raw_bytes(plugin.json)` 的 Ed25519 签名。`\n` 表示一个 LF，`||` 表示字节拼接。同级 `plugin.json.sig` 为 128 个小写十六进制字符，可附一个 LF。描述签名覆盖权限、参数、预算、最低版本和视图等全部字段。
4. 从独立的可信渠道读取预置公钥，格式为 64 个小写十六进制字符，可附一个 LF。禁止信任插件自带的公钥。校验描述签名、Schema 和语义关联，逐架构核对实际长度、摘要及制品签名。任一失败时不得安装或执行。

### 通用插件离线校验

先[恢复测试文件](github-releases.md#恢复测试文件)，再沿用第 1 节的 Python 环境，在仓库根目录核验已发布的双架构示例。

```sh
"$py" docs/plugin-v1.1/check.py --release plugins/load/plugin.json \
  --key plugins/generic-release-key.hex --report plugins/load/report.example.json
```

社区作者可用 `--draft` 校验未发布的清单，并按[投稿指南](community-plugins.md)提交源码。新版本须同时支持两个架构。升级要求版本递增，不得扩大权限、提高时间或资源预算、缩短最小间隔。需要新增权限或更大预算时使用独立 ID 重新审核和授权。当前版本不支持自动降级。

### GitHub 下载约定

- Agent 使用固定路径 `https://github.com/milo-dev-tools/featherprobe/releases/download/<完整插件 ID>-v<版本>/<文件名>`。完整 ID 包含 `featherprobe-` 前缀，例如 `featherprobe-load-v0.2.1`。禁止使用 `latest`、浮动分支或面板下发的 URL。WSS 消息和签名格式保持不变。
- 使用 HTTPS，接受直接返回的 200，或者一次 301、302、303、307、308 跳转后返回 200。跳转只允许 `release-assets.githubusercontent.com` 或 `objects.githubusercontent.com`，拒绝用户信息、自定义端口、片段和多重跳转。请求不携带节点令牌、面板地址或 Cookie。下载失败不得降级到其他来源。
- `server/public/plugins/` 和 `server/public/agent/` 供本地构建校验和历史记录使用。`.assetsignore` 排除二进制。

### 通用插件安装

在同一版本标签下载 `plugin.json`、`plugin.json.sig` 和 `<插件 ID>-linux-<架构>`，架构为 `x86_64` 或 `aarch64`。先验描述，再按受信描述校验制品。提交前复核旧版本与授权，在安全目录存下签名和描述记录 `.<插件 ID>-<程序 SHA-256>.v11`，随后原子切换程序。

### 节点安装和更新

以下为 Media v1 路径。

1. Agent 使用构建时固定的公钥和本机架构验证签名，拒绝未知版本、错误架构、降级和超限文件。旧版 Media 0.1.0 可继续根据内置摘要识别。
2. Agent 直接从 `featherprobe-media-v<版本>` 标签下载 `featherprobe-media-linux-<架构>`，边下载边验证长度与 SHA-256。校验失败时不能执行或替换程序。
3. 临时文件和目标文件在同一目录。提交前复查目录和旧文件状态，保存与摘要绑定的签名记录，再原子发布程序文件。首次安装禁止覆盖既有文件，更新保留启停状态。后续同协议更新仍需使用受信任发布公钥并满足本机参数约束。
4. 卸载只清理 Media 程序、对应的签名记录及旧管理标记，保留 Agent 配置、节点级安装权限、其他插件和历史审计。完全撤销权限的操作见[商店使用说明](plugin-store.md)。

## 10. 开发与验收清单

清单和报告采用 [JSON Schema 2020-12](https://json-schema.org/draft/2020-12)。校验 Media 时先注册本地 report.schema.json，再加载 media.report.schema.json，禁止解析远程引用。Schema 负责结构校验，调用方另行验证摘要、字段关联、参数组合、任务归属与结果完整性。

**本地回归**　在仓库根目录按第 1 节准备环境，执行 `npm ci --prefix server` 和 `npm --prefix server run test:catalog` 校验目录与界面。v1.1 [校验器测试](plugin-v1.1/test_check.py) 使用临时测试密钥及模拟制品，另需在两个架构上独立验收实际行为。

| 阶段 | 验收条件 |
|---|---|
| 插件作者交付 | 源码、锁文件、清单草稿、示例、报告约束、说明及测试齐全。--help 和 --version 离线可用。无效参数退出 2 且 stdout 为空 |
| 协议测试 | 验证未知参数、超长输入、缺失字段、多行输出、非法 UTF-8、非零退出、跨节点回包、版本不符、重复任务、迟到结果 |
| 资源测试 | 验证断网、慢响应、输出洪泛、子进程残留、取消与超时。确认并发被限制，探针 2 秒或 5 秒上报及终端输入不中断 |
| 发布测试 | 覆盖篡改文件、错误架构、无效签名、权限扩大、拒绝降级、升级保留启停及卸载。校验失败时不会运行待验证文件 |
| 面板测试 | 覆盖待上报、未安装、停用、离线、缓存命中、检测中、部分失败、过期和重新检测，检查高开销逐次确认与越权拒绝、私有默认值和视图回退 |
| 兼容测试 | 旧节点仍可安装和运行 Media。未协商通用能力的节点不得收到新字段。篡改描述、越权更新及未经确认的高开销执行请求均被拒绝 |
