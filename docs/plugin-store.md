# 插件商店与节点管理

**商店负责安装和更新，服务器页面负责运行和管理。** 每次只操作一台服务器。可先在商店点「选择服务器」，各插件卡片会显示该节点的安装状态。也可以先找插件，点「查看详情」再选服务器。从服务器卡片点「＋」进入时会带入该节点。

可按名称、主机名、ID 或 IP 搜索，按分组和状态筛选，每页显示 8 台。插件详情还能筛选「可安装」「已安装」「可更新」等状态。核对「目标服务器」中的名称、ID、Agent 版本和上报时间，再点「确认安装」或「确认更新」。选择、切换和清空目标都不会下发命令。节点离线时暂停操作，节点被移除时需重新选择。

服务器卡片在流量栏显示插件头像。点头像可启动、停用、卸载，或通过「检测与报告」打开独立运行页。图标较多时，点「+N」或「服务器 → 详情 → 插件」展开全部。桌面并排展示参数与报告，手机端分为两个标签。Media 支持过滤异常、逐行展开判断依据和导出原始 JSON 报告。

运行页左上角的返回按钮会恢复原列表的筛选、排序和滚动位置。从服务器详情或商店进入，或者在运行页换过服务器，点返回会打开当前节点详情的「插件」标签。从商店进入时，也可用浏览器后退回到原插件和原目标服务器。

[Media 0.1.0](../plugins/media/README.md) 会从目标 VPS 的网络出口检测 10 个服务，支持 IPv4、IPv6 和双栈。探测只访问公开页面，不继承 Agent 的代理和登录凭据。页面可达与地区提示无法证明订阅、播放、完整片库或 AI 对话权限。

[系统性能诊断 0.2.0](../plugins/load/README.md) 需要 Agent 0.5.0 或更高版本。它沿用 `nodepulse-load`，已安装「系统负载快照 0.1.0」的节点可在商店选择「更新」。检测按需运行，可复用 15 秒内的结果，两次实际启动至少间隔 60 秒。

**Agent 0.9.0 可选高级权限**　商店按版本显示[权限分档](plugin-permissions.md)。在服务器页的系统性能诊断中，可单独验证并统计 SSH 登录失败记录。先完成[节点采集器授权](../collectors/ssh-summary/README.md)。未配置、旧版或日志不可读时，普通检测仍可使用。高级统计仅当前登录短时可见，分享和导出只包含普通报告。

- **排查卡顿**　选择 1 秒（默认）或 2 秒采样。报告会结合 CPU 忙碌度与虚拟化抢占时间（CPU Steal）、内存和 Swap、磁盘读写速率、I/O 等待及资源压力（PSI）给出排查建议。一次短采样只能反映当时的情况，建议在卡顿发生时检测。
- **定位进程**　默认分别列出 CPU 和内存占用最高的 10 个可见进程。单进程 CPU 以单个逻辑核心为 100%，多线程任务可超过 100%。内存按驻留内存（RSS）排序。仅回传进程短名称、PID 和对应占用量，不读取命令行、环境变量或用户名。
- **控制采集范围**　若不希望面板接收进程信息，检测前将「进程采集」设为「仅系统指标」（`processes=summary`）。登录后导出的 JSON 保留本次采集的原始数据。包含排行的 JSON 请妥善保管。

[路由跟踪工具 0.1.0](../plugins/trace/README.md) 支持 IPv4 和 IPv6。从 Cloudflare、Google 和阿里云公共 DNS 中选择一个目标，设置最大跳数和每跳超时。插件逐跳尝试连接目标的 HTTPS 端口，显示响应地址、往返延迟和状态。中间跳超时时折线断开，后续跳点仍可能正常。报告可能包含内网 IP，导出后请妥善保管。

[回程线路检测 0.2.0](../plugins/backtrace/README.md) 从所选 VPS 发出 IPv4 ICMP 探测。默认全选北京、上海、广州、成都的电信、联通、移动及成都教育网共 13 个固定目标，也可只选关心的线路。报告按目标汇总途中识别出的骨干网，展开可查看每跳 IP、AS 编号、往返延迟和状态。没有中间跳证据时，不能凭目标运营商判断回程线路。报告中的跳点地址可能包含内网 IP。

## 分享检测报告

1. 在「服务器」选择节点和插件，进入「检测与报告」。检测成功后，在「检测报告」标题旁点「分享」。也可以使用仍在保留期且版本匹配的历史成功结果。
2. 核对节点、插件和检测完成时间，选择 1 小时、24 小时（默认）或 7 天。默认隐藏自由文本、逐跳 IP 和目标地址。确需展示时再勾选对应选项，逐跳地址可能包含内网 IP。对没有内置公开字段清单的标准插件，每次发布前都要核对本次公开字段。
3. 点「生成分享链接」，用「打开」检查展示内容，再点「复制链接」。链接包含 `#` 后面的访问码，请完整复制。任何持有完整链接的人都可在有效期内查看、转发和保存该快照。
4. 回到同一插件的分享弹窗可再次复制或撤销。也可以从侧边栏「分享卡片」选择服务器，点「管理报告链接」，集中查看和撤销本机全部插件的链接，包括已卸载的插件。

系统性能诊断的公开快照会移除两组进程排行，不披露单个进程的名称、PID 或占用量。其他报告按各自的字段规则分享。快照不随「只看异常」等筛选或下一次检测更新。公开页没有终端和重新运行入口。Media 按网络协议对照服务，回程线路可按运营商筛选并逐跳展开，通用插件按声明展示图表、指标及表格。打印时可在浏览器选择另存为 PDF。

撤销、到期或删除节点后，原链接后续请求将失效。已经读到的内容、截图和下载副本无法收回。每台服务器的每款插件最多保留 10 条有效链接，整个面板最多 200 条。

## 本地体验与接入范围

在已安装依赖的 `server/` 目录运行 `npm run preview:plugins`，打开 [本地多插件演示](http://127.0.0.1:8795)。这个进程仅监听本机，沿用正式面板静态资源，用内存模拟 6 台服务器、8 款插件和任务响应。操作不会连接真实节点，重启演示即可重置。法兰克福和香港节点均有回程线路示例。还可在法兰克福节点查看路由跟踪报告或体验 Network 更新，在香港节点查看系统性能诊断，在新加坡节点试用安装，在东京节点对比 Media 与 IP Info 报告。

要体验节点较多时的操作，在 `server/` 运行 `PREVIEW_NODES=142 npm run preview:plugins`。可指定 6 至 254 台。搜索「边缘网关」可看到两个同名的香港节点，分别属于生产环境和测试环境，ID 为 `srv_demo007` 与 `srv_demo008`。两台的插件状态相互独立。

内置目录包含 Media、系统性能诊断、路由跟踪工具和回程线路检测。IP Info、Network、System 和 Benchmark 的示例清单与数据仅存在于 `tests/plugin-preview.mjs`，不会随 Worker 静态资源发布。

- Hub 从 [注册表](../server/src/plugins.js) 返回 `GET /api/plugins`。其中 `plugins` 是已注册的清单，`supported` 列出具备服务端适配器的 ID。只有清单的条目标为「暂未适配」。节点上报只提供安装状态。尚未登记的 ID 仅暂存版本和摘要等清单字段，不授予执行权限。
- 面板用清单生成 `integer`、`enum` 和 `enum_list` 控件。通用插件按声明渲染表格、指标、状态和柱状图或折线图。管理员也可查看转义后的 JSON。Media 另有双栈视图。报告查询可携带 `?plugin=<id>`，省略时默认查询 Media。管理请求、缓存、结果和最近成功记录按节点与插件区分，每台节点仍只允许一个活动任务。
- [社区插件](community-plugins.md)通过源码 PR 审核并由官方签名。点击商店「投稿插件」可查看指南。详情页的绿色「社区认证」标记提供审核来源，蓝色「官方插件」标记对应官方维护的项目。动态上架需要面板配置 `PROJECT_URL` 和节点 Agent ≥ 0.8.1。目录刷新失败时暂停动态安装，已登记的版本仍可按实机状态管理。
- 内置通用插件按[发布流程](plugin-standard.md#通用插件上架命令)审核、签名、生成目录并部署。当前支持本机只读和经审核的 HTTPS、IPv4 ICMP 检测。[硬件测评 0.1.0](../plugins/benchmark/README.md) 要求 Agent 0.10.0 或更高版本，运行前需[逐次确认](plugin-standard.md#73-硬件测评逐次确认)资源用量。Agent 0.3.0 和 0.4.0 只识别 Media。

## 首次设置

使用本分支的 `server/` 部署 HTTPS 面板，保留仓库目录结构。维护者先将签名制品发布到 [GitHub Releases](github-releases.md)，核验后再用 Wrangler 部署匹配的商店目录。Hub 自动建表，无需新建 D1、KV 或另一套 Worker。

### 新增节点

1. 在 HTTPS 面板点「添加服务器」。生成命令前可取消默认勾选的「允许面板在此节点安装和管理签名插件」。勾选时，安装命令带 `--allow-plugin-install`，表示允许此节点接收面板的安装、更新、启动、停用和卸载请求。
2. 在目标 VPS 执行生成的命令。命令从固定版本标签下载安装脚本，按面板内置的 SHA-256 校验后才执行。脚本按架构验证并安装 Agent，授权时会写入 `NODEPULSE_PLUGIN_INSTALL=1`。直接调用脚本全新安装且未指定授权开关时，默认写入 `0`。面板的终端开关与插件权限相互独立。
3. 等待 Agent 上线并上报清单。通用插件要求 Agent 0.5.0 或更高版本及 `plugin_generic_v1` 能力，回程线路检测 0.2.0 要求 0.7.0 或更高版本，Media 从 0.3.0 起可安装。还需 Linux x86_64 或 aarch64、root 运行身份、WSS 连接和安全的安装目录。目录 `/usr/local/libexec/nodepulse/` 及上级路径须由 root 拥有，组和其他用户不可写，不使用符号链接。

### 已有节点升级并授权

发布新版本后，已有节点的 Agent 仍需管理员手动升级。**先结束该节点的终端会话和检测任务。** 使用原脚本部署的 systemd 节点，可在商店复制升级授权命令到 VPS 执行。该命令从 [Agent 0.8.1](https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-agent-v0.8.1) 的发布标签获取安装脚本，校验通过后传入 `--upgrade --allow-plugin-install`。

升级脚本保留现有连接配置，设置安装授权并重启 Agent，无需重新创建服务器或获取令牌。只传 `--upgrade` 会保留原授权状态，传 `--upgrade --disable-plugin-install` 可在升级时撤销安装授权。重启会结束该进程管理的终端和检测。原来以非 root 身份运行或使用明文 WS 的节点还需要满足上面的运行条件。手动部署可参照 [Agent 说明](../agent/README.md) 配置环境变量，重新启动服务后查看清单。

## 安装、更新和运行

| 目标 | 操作 | 节点行为 |
|---|---|---|
| 首次安装 | 商店选中可安装的节点，核对名称和 ID 后点「确认安装」 | Agent 在后台校验并下载程序，完成后默认停用 |
| 启动 | 在服务器页面点插件图标，选「启动」 | 打开执行权限，空闲时没有常驻检测进程 |
| 检测 | 选择回程目标、路由跟踪目标和协议、诊断采样间隔与进程采集范围或 Media 服务，点「开始检测」 | 可取消或离开页面，回来查看任务与报告。勾选「跳过缓存」会请求新检测 |
| 更新 | 在商店核对目标服务器、当前版本和目标版本，点「确认更新」 | 只接受版本更高的兼容发布，保留原启停状态。未知版本不能覆盖 |
| 停用 | 点插件图标，选「停用」 | 关闭执行权限，保留程序 |
| 卸载 | 选「卸载」，核对节点名称，点「确认卸载」 | 删除所选插件及对应签名记录。卸载 Media 时清理其旧管理标记。保留节点安装授权与历史报告，可回到商店重新安装 |

每个节点同一时刻只能执行一个插件任务。请等待安装或更新完成再执行其他操作。检测期间可先取消检测。安装和更新的 Hub 确认期限为 60 秒，其他三项管理操作为 12 秒。超时或断线后先核对清单或节点文件，再决定是否重试。

## 授权范围和撤销

| 本地设置 | 面板可执行的操作 |
|---|---|
| `NODEPULSE_PLUGIN_INSTALL=1` 且满足运行条件 | 安装、更新、启动、停用、卸载 |
| 仅有旧标记 `/usr/local/libexec/nodepulse/.media-managed` | 在支持此能力且以 root 运行的 Agent 上启动、停用、卸载已装的 Media。不能安装或更新 |
| 两者都没有 | 可按需运行已启用且版本兼容的插件，不能管理其文件 |

撤销安装权限时，在 `/etc/nodepulse/agent.env` 把 `NODEPULSE_PLUGIN_INSTALL` 设为 `0`。若手动设置了优先级更高的 `FEATHERPROBE_PLUGIN_INSTALL`（0.8.1 起支持），请一并移除或设为 `0`。若要完全撤销面板的文件管理权限，同时删除旧标记。先结束终端与检测，再重启服务使配置生效。

```sh
sudoedit /etc/nodepulse/agent.env
# 仅在完全撤销管理权限时删除旧标记
sudo rm -f /usr/local/libexec/nodepulse/.media-managed
sudo systemctl restart nodepulse-agent
```

撤销授权不会停用或移除已有程序。要同时禁止新检测，可先在服务器页停用，或按下文在 VPS 上关闭执行位。

## 清单和故障排查

Agent 在连接时发送插件清单，之后约每 10 秒检查一次本地安装文件、执行位和授权，状态变化时发送 `plugins_updated`。管理命令完成时直接随 `plugin_managed` 返回新清单。Hub 在收到清单时写入 `hello.plugins_reported_at`，时间表示最后收到清单的时刻。监控数据的上报时间独立计算。

- 绿色角标表示可检测，橙色暂停标记表示已停用或需检查版本，灰色图标可点击查看未安装、离线或等待上报等原因。
- 「未安装」表示 Agent 明确上报了不含该插件的有效清单。未安装的节点可以直接跳到商店，目标节点自动选中。
- 「已安装 · 已停用」和「已安装 · 已启用」分别对应关闭和打开执行位。仅在线、已启用且版本兼容的节点可运行。执行前仍需通过 Agent 校验。
- 「已安装 · 可更新」表示商店有更新版本。版本未知或不兼容时，面板不会直接执行插件或覆盖文件，请先核对来源和版本。
- 「需升级 Agent」表示该 Agent 不支持插件协议。「等待上报」和「清单未上报」表示还无法判断安装情况。
- 离线时展示上次上报的状态，不能启动检测。重连后先等待新连接的清单，避免把上一条连接的安装信息当成当前状态。

| 问题 | 建议检查 |
|---|---|
| 未显示安装或更新按钮 | 先在插件详情选择服务器，再核对 Agent 版本、当前连接、授权及目录权限。明文 HTTP 本地预览不能生成 HTTPS 升级授权命令 |
| 性能诊断没有进程排行或不足十项 | 确认已选择采集排行。进程可见范围受插件运行身份和 `/proc` 挂载设置影响。CPU 排名只统计两次采样均能识别的同一进程。公开分享始终省略排行 |
| 性能诊断缺少 PSI 或磁盘读写数据 | 检查系统是否提供 `/proc/pressure/` 和 `/sys/block/`。缺失值表示无法采集，不代表资源压力或读写速率为零 |
| 回程检测显示「ICMP 受限」（`unavailable`） | 确认 Agent 至少为 0.7.0，回程插件已更新到 0.2.0。若 `ping_group_range` 未覆盖 GID 65534，核对本机插件管理授权，并检查是否关闭了代测或容器禁止 Agent 使用 ICMP。无需修改内核组范围 |
| `unsupported_arch` 或 `unsupported_version` | 核对节点架构、现有文件和版本。新版、未知版本或协议不兼容时不会自动降级 |
| `download_failed` | 如果 Agent 0.8.0 因仓库更名拒绝额外跳转，请[升级到 0.8.1](github-releases.md#仓库迁移)。对直接下载的节点，检查 VPS 能否通过 HTTPS 访问 `github.com`、`release-assets.githubusercontent.com` 和 `objects.githubusercontent.com`。旧节点还应检查面板同源下载路径及 Worker 到 GitHub 的连通性 |
| `verification_failed` | 检查发布清单、签名、大小、摘要及 GitHub 对应标签的文件是否来自同一发布，勿跳过校验 |
| `install_failed` 或 `policy_denied` | 检查磁盘空间、文件归属、目录写权限和内核限制 |

## Media 本地管理

未授权一键安装时，也可在 HTTPS 商店展开「手动安装 Media」，复制命令到 VPS 执行。手动命令从 GitHub Releases 下载并校验 SHA-256，请确保面板和文件来源可信。该操作不会授予面板后续管理权限。

Agent 0.3.0 兼容内置摘要匹配的旧版 Media 0.1.0。若需离线首次安装此版本，将可信来源的 `plugins/media/dist/` 中对应的 Linux 文件和 SHA256SUMS 放到 VPS 同一目录。已有程序请走商店更新，避免覆盖原文件。

```sh
(
  set -eu
  case "$(uname -m)" in
    x86_64|amd64) bin=nodepulse-media-linux-x86_64 ;;
    aarch64|arm64) bin=nodepulse-media-linux-aarch64 ;;
    *) exit 1 ;;
  esac
  grep "  $bin$" SHA256SUMS | sha256sum -c -
  test ! -e /usr/local/libexec/nodepulse/nodepulse-media
  test ! -L /usr/local/libexec/nodepulse/nodepulse-media
  sudo install -d -m 0755 /usr/local/libexec/nodepulse
  sudo install -o root -g root -m 0644 "$bin" /usr/local/libexec/nodepulse/nodepulse-media
)
```

- 启用插件可执行 `sudo chmod 0755 /usr/local/libexec/nodepulse/nodepulse-media`。
- 停用插件可执行 `sudo chmod 0644 /usr/local/libexec/nodepulse/nodepulse-media`。停用会拒绝新任务，想中止当前任务可先点「取消检测」。
- 本地预览的 127.0.0.1 指向访问者本机。远程 VPS 请使用部署后的 HTTPS 地址，或把已校验的文件拷到 VPS。

## 运行边界

- 仅支持 Linux x86_64、aarch64。需要挂载 /proc，并允许 close_range 的 CLOEXEC 标志（通常为 Linux 5.11 或更新内核）。受限容器和旧内核可能返回 policy_denied。检查挂载、系统调用限制、文件归属、执行位和摘要。面板中的已启用表示文件具有执行位，实际启动前还会验证每个文件。
- [Agent](../agent/src/plugins.rs) 只执行通过签名和身份校验的插件。通用参数限整数、枚举和枚举列表。按打开的文件描述符校验并执行，禁止替换路径、传入 URL、脚本或其他可执行程序。root Agent 清除附加组并降到 UID/GID 65534，非 root Agent 沿用服务身份。子进程关闭继承的描述符，清空环境，单独设置线程栈，启用 no_new_privs，按清单限制地址空间，最多 40 MiB。通用插件需内核支持 seccomp 过滤，无网络权限时禁止创建网络套接字。限制不涵盖所有文件读取路径或外部请求目标，仍须审核来源。断线、取消和超时立即结束进程组并回收。每次连接最多接受 4096 个不同的成功启动任务，超过后需重连。
- 安装和更新使用[逐平台签名](plugin-standard.md)。Agent 用内置公钥验签，再从固定的 GitHub Releases 标签下载程序。Agent 0.8.0 起只允许一次到 GitHub 发布资源域名的 HTTPS 跳转。旧版通过面板原路径获取 Worker 转发的已批准文件。复核字节数和 SHA-256 后才在同一目录原子替换。后续同协议、同发布公钥且调用参数兼容的 Media 版本可通过商店更新。单个发布包上限为 4 MiB。通用插件同时验证描述签名，节点用同目录的 `.<插件 ID>-<sha256>.v11` 保存记录。Media 使用 `.media-<sha256>.json`。备份已安装的新版本时请同时保留该文件。
- [ICMP 代测](../agent/src/plugins/icmp.rs) 只适用于 Agent 已审批的回程检测版本。正常节点继续使用非特权 ping。需要禁止代测时，将 `NODEPULSE_ICMP_BROKER=0` 加入 Agent 环境并重启。若要停止所有回程检测，请停用该插件。
- [Hub](../server/src/plugins.js) 的登录态和同源校验适用于任务写操作。使用单管理员身份记录审计。并发上限为每节点 1 个，按插件清单限制启动间隔。重复提交同一任务返回已有 ID。Media 正常报告缓存 24 小时，含 unknown 或 network_error 的报告缓存 5 分钟，重连或插件状态变更后缓存失效。失败时保留前一次成功报告，标注历史结果。任务与报告默认保留 7 天，删除服务器时一并清除。
- 监控上报间隔不会触发检测。浏览器按请求 ID 查询管理任务状态。运行页仅轮询当前服务器和插件的活动任务，离开后已启动的检测继续运行。Hub 复用现有 alarm 处理超时和清理，未增加常驻计时器。协议与后续目标见[插件标准](plugin-standard.md)。

## 验证

```sh
# 从仓库根目录校验两个 Linux 平台的签名及静态文件
# 通用校验需先按插件标准第 1 节准备 Python 环境
(cd plugins/load && cargo test --locked --offline)
(cd plugins/trace && cargo test --locked)
# 以非 root 用户验证安装、升级、撤销和回滚，仅使用模拟服务和临时目录
node tests/install.mjs
(cd plugins/media && cargo test --locked)
# 在 Linux 上执行 Agent 单测。run_installed_media 需要已安装和启用 Media，会访问公开服务。
(cd agent && cargo test --locked)
(cd agent && cargo test --locked run_installed_media -- --ignored)
# 仅在隔离的 Linux 测试机以 root 执行。此测试仅修改 /tmp 下的临时副本。
(cd agent && cargo test --locked managed_media_lifecycle -- --ignored)
(cd agent && cargo test --locked install_on_scratch_volume -- --ignored)
(cd agent && cargo test --locked signed_load_lifecycle -- --ignored)

# server 目录已 npm ci。自动创建隔离的临时 Worker
(cd server && npm run test:catalog && npm run test:plugins && npm run test:sharing)
```

插件端到端测试使用临时节点和模拟回包，不调用外部服务。它检查安装授权、发布物选择、首次停用、升级保留启停状态、禁止降级、卸载确认、回执归属、并发、去重、缓存、取消、断线和超时。使用独立的本地开发数据目录，关闭真实通知渠道。
