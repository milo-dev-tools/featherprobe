# FeatherProbe Media 0.2.1

按需运行的独立 Rust 命令行插件。一次执行完成所选检测，标准输出为一行 JSON，随后进程退出。无需 root、curl、Python、Node.js 或额外的 TLS 动态库。不会启动后台服务，不改写 Agent 配置。

0.2.1 修复了大页面截断导致的漏判，更新了 Netflix 片目、YouTube Premium 页面和 Prime Video 市场的识别规则。继续采用 Media v1 的 11 列报告。旧版面板请先更新至支持此版本的面板，再在插件商店升级 Media。已有的启停状态会保留。

## 先看哪一列

每项服务的 IPv4 和 IPv6 分开检测。先看公开页面是否可达，再看服务给出了什么信息。登录页可以访问时，账号权限仍然未知。展开行可查看 HTTP 状态、判断依据、耗时和 DNS 比对。遇到限流、验证页、跨站跳转、截断或矛盾的提示时，不根据缺失的提示作肯定判断。

| 服务 | 0.2.1 如何判断 | 可以得出的结论 |
| --- | --- | --- |
| Netflix | 比对两个非自制片样本。Open Graph 或电影、剧集的 JSON-LD 元数据中的 HTTPS 地址必须指向当前片目。两页均完整返回 404 时，才尝试第三个对照片目 | 非自制片可见，或对照成功时提示「疑似仅自制」。下架、改版也会影响结果，不能证明完整片库或实际播放 |
| Disney+ | 检查页面中明确的地区支持标记和对应国家码，识别地区错误码 73 | 支持该地区、地区受限或未知。只有页面语言时标弱提示 |
| YouTube Premium | 标题出现在正文中时，须同时核对 Premium 路径和应用数据中的站点、标题及规范网址。另查订阅按钮、明确的地区拒绝文案以及应用地区设置 | 识别到 Premium 页仅说明页面可达。订阅入口可见也不保证能购买 |
| Prime Video | 分开判断当前市场和明确的服务限制标记 | 仅有市场时只显示市场，明确允许或拒绝时才说明地区支持情况 |
| HBO Max、Spotify、TikTok | 分别读取市场配置、应用配置中的市场及 TikTok 应用上下文 | 提示服务市场。不会把语言路径当作 Spotify 市场 |
| ChatGPT、Claude、Gemini | 检查各自的应用标识和登录入口，识别明确的地区错误与同源限制跳转 | 区分入口已验证、登录页、地区受限和未知。不会发送对话请求 |

匿名检测不提交注册、设备授权或付费请求。平台未在公开页面给出可靠信号时，结果会少于使用私有接口的工具。普通 403、验证页和 429 不推断为地区封锁。HTTP 451 单列法律限制。

## DNS 比对与隐私

每个服务、每个地址族在剩余预算内最多额外请求一次 [Google Public DNS 的 HTTPS 接口](https://developers.google.com/speed/public-dns/docs/doh/json)。只查询所选服务的固定域名，按协议使用 A 或 AAAA，设置 `edns_client_subnet=0.0.0.0/0`，单次最多 1.6 秒，响应上限 32 KiB。公网解析服务能看到请求的出口 IP 和域名。比对不会修改系统 DNS，也不会连接参考答案中的地址。

| `dns_evidence` | 含义 |
| --- | --- |
| `consistent` | 系统解析与参考答案至少有一个共同地址，与原生解析相符，不能确认直连 |
| `different` | 两组有效答案没有交集，可能是分流，也可能是 CDN 调度、地域或缓存差异 |
| `non_public` | 本地解析出现非公网地址，停止连接 |
| `unknown` | 没有本地答案、剩余时间不足或参考结果不可用 |

分享保留平台、地址族、状态、证据分类、地区提示及来源、HTTP 状态和耗时。原始网页、解析地址、域名链和账号信息不会写入报告。默认告警沿用页面状态，DNS 差异不会单独触发异常或恢复。

## 通过面板使用

在已授权的 Agent 0.3.0 节点上，从商店一键安装 Media，安装后默认停用。在服务器页点圆形 Media 图标，启动后再选择「开始检测」。后续同协议签名版本可通过商店更新，保留启停状态。安装和管理需要节点授权与 root 身份，独立运行下方命令无需授权。详见[商店使用说明](../../docs/plugin-store.md)。

## 直接运行

从版本页下载 Linux 对应架构的文件与 SHA256SUMS 到同一目录。执行下面的命令验证文件并启动检测。校验和只检查文件一致性，请从可信渠道取得程序和校验文件。

```sh
case "$(uname -m)" in
  x86_64|amd64) bin=featherprobe-media-linux-x86_64 ;;
  aarch64|arm64) bin=featherprobe-media-linux-aarch64 ;;
  *) echo "不支持该架构" >&2; exit 1 ;;
esac
grep "  $bin$" SHA256SUMS | sha256sum -c - || exit 1
chmod +x "./$bin"
"./$bin" --json
```

旧版 Media 0.1.0 也可离线接入 Agent，须与 Agent 内置摘要一致。查看[本地管理](../../docs/plugin-store.md#media-本地管理)了解固定目录安装、启用和停用方式。已有程序请使用商店更新。

在 Mac 上可进入本插件目录运行 `cargo run --locked -- --pretty`，结果代表 Mac 自身的网络出口。

## 命令与参数

```sh
featherprobe-media --json
featherprobe-media --ip 4 --services netflix,disneyplus,youtube_premium --pretty
featherprobe-media --ip 6 --services chatgpt,claude,gemini --timeout 5 --jobs 1
featherprobe-media --list
```

| 参数 | 默认值 | 说明 |
|---|---|---|
| --ip | both | 4、6 或 both，按地址族独立连接 |
| --services | 全部 | 逗号分隔的固定服务 ID，去重并保留输入次序 |
| --timeout | 8 | 每个服务、每个地址族的总预算，1–15 秒，包含片目交叉验证、同源跳转和 DNS 比对 |
| --jobs | 3 | 并发检测数 1–3，小内存机器建议 1 |
| --json | 默认 | 机器读取，单行 JSON |
| --pretty | 关闭 | 多行缩进，便于手动查看 |
| --list | — | 仅打印服务 ID 数组，不发网络请求 |

支持 netflix、disneyplus、youtube_premium、prime_video、hbo_max、spotify、tiktok、chatgpt、claude、gemini。只对内置 HTTPS 目标发送匿名 GET，最多跟随三次同源跳转。不使用系统代理环境变量、不传账号或 Cookie、不接受自定义 URL。

插件按服务和地址族限制解压后的累计读取量。Prime Video 为 6 MiB，Netflix 的片目共享 5 MiB，Disney+ 和 HBO Max 各 4 MiB，YouTube Premium 和 Gemini 各 2 MiB，其余各 512 KiB。检测大页面时可能比已发布的 0.2.0 多用流量。超限时标记 `truncated=true`，保留 HTTP 状态，放弃根据不完整的页面判定访问范围。即使 HTTP 返回 200，也可能因响应过大或未识别页面而得到「页面未知」。延长超时无法解除读取上限。

## Agent 调用约定

Agent 0.3.0 使用固定路径、独立参数和清空后的环境启动子进程，在监控循环内非阻塞读取输出。单机同一时刻只启动一个实例。总预算为 ceil(服务数 × 地址族数 ÷ jobs) × timeout + 15 秒，默认全量 71 秒。超时会终止并回收子进程。

- 退出码 0 表示已生成完整报告，具体平台状态需读取 results。参数错误返回 2，诊断信息仅写入 stderr。其他非零退出、超时或 JSON 解析失败按插件异常处理。
- 顶层 schema_version 为 1。checked_at_ms 是开始检测时的 Unix 毫秒时间，duration_ms 是本次用时。results 按服务排列，双栈时先 4 后 6。单项 elapsed_ms 包含解析和读取时间，不能当作网络延迟。
- 插件本身不写缓存。面板按节点、参数和版本缓存最长 24 小时，含网络错误或未知状态时最多缓存 5 分钟，出口变化或手动刷新时重新执行。请勿接到 2 秒一次的指标采集循环。

以下为 0.2.1 单行结果，另有[完整双栈样本](next/report.example.json)。

```json
{
  "service": "netflix",
  "ip_version": 4,
  "status": "reachable",
  "reason": "title_metadata",
  "access": "catalog_visible",
  "dns_evidence": "consistent",
  "region_hint": "JP",
  "region_source": "request_country",
  "http_status": 200,
  "elapsed_ms": 830,
  "truncated": false
}
```

| status | 建议展示 | 判断依据 |
|---|---|---|
| reachable | 页面可访问 | 检测到平台页面、应用标识、影片元数据或登录页 |
| restricted | 访问受限 | 明确的地区提示、限制错误码或 HTTP 451 |
| unknown | 无法判断 | 验证页、限流、跨站跳转、未识别的响应或普通 403 |
| network_error | 网络异常 | 解析、连接、证书、读取或超时异常。no_address 仅表示本次未获得该地址族的可用解析结果 |

`region_hint` 与 `region_source` 成对出现，未知时均为 `null`。来源包括请求国家、应用设置、服务市场和页面本地化。旧版报告中的 `url_locale` 只作弱提示。地区提示不能断定 IP 归属或账号地区。详见[报告校验](../../server/src/media-report.js)、[平台判定](src/rules.rs)和[固定地址](src/main.rs)。

## 开发

```sh
cargo test --offline --locked
npm --prefix ../../server run test:media:evidence
cargo test --locked --test cli -- --ignored  # 仅显式开启时访问公网
cargo build --release --locked
```

Linux 静态发布可使用 x86_64-unknown-linux-musl 或 aarch64-unknown-linux-musl 目标。交叉构建还须准备匹配的 C 编译器与链接器供 TLS 依赖使用。依赖版本已锁定在 Cargo.lock。

## 下载校验

从 [Media 版本页](https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-media-v0.2.1)下载适配节点架构的 Linux 程序。macOS 构建仅供本地试跑。

Agent 按[清单](manifest.json)核对程序大小和 SHA-256，并用预置的 [Media 公钥](release-key.hex)验证 Ed25519 签名。签名覆盖插件 ID、版本、报告协议版本、平台、字节数和摘要。可参阅[签名格式](../../docs/plugin-standard.md#发布包与签名)和[下载校验说明](../../docs/github-releases.md#下载校验)。
