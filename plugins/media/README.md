# NodePulse Media 0.1.0

按需运行的独立 Rust 命令行插件。一次执行完成所选检测，标准输出为一行 JSON，随后进程退出。无需 root、curl、Python、Node.js 或额外的 TLS 动态库。不会启动后台服务，不改写 Agent 配置。

## 通过面板使用

在已授权的 Agent 0.3.0 节点上，从商店一键安装 Media，安装后默认停用。在服务器页点圆形 Media 图标，启动后再选择「开始检测」。后续同协议签名版本可通过商店更新，保留启停状态。安装和管理需要节点授权与 root 身份，独立运行下方命令无需授权。详见[商店使用说明](../../docs/plugin-store.md)。

## 直接运行

从 [Media 0.1.0 发布页](https://github.com/milo-dev-tools/nodepulse/releases/tag/nodepulse-media-v0.1.0) 下载对应的 Linux 程序和 `SHA256SUMS` 到同一目录。执行下面的命令验证文件并启动检测。校验和只检查文件一致性，请从可信渠道取得程序和校验文件。

```sh
case "$(uname -m)" in
  x86_64|amd64) bin=nodepulse-media-linux-x86_64 ;;
  aarch64|arm64) bin=nodepulse-media-linux-aarch64 ;;
  *) echo "不支持该架构" >&2; exit 1 ;;
esac
grep "  $bin$" SHA256SUMS | sha256sum -c - || exit 1
chmod +x "./$bin"
"./$bin" --json
```

旧版 Media 0.1.0 也可离线接入 Agent，须与 Agent 内置摘要一致。查看[本地管理](../../docs/plugin-store.md#media-本地管理)了解固定目录安装、启用和停用方式。已有程序请使用商店更新。

在 Mac 的 `plugins/media/` 目录可执行 `cargo run --release --locked -- --pretty`，结果代表 Mac 自身的网络出口。

## 命令与参数

```sh
nodepulse-media --json
nodepulse-media --ip 4 --services netflix,disneyplus,youtube_premium --pretty
nodepulse-media --ip 6 --services chatgpt,claude,gemini --timeout 5 --jobs 1
nodepulse-media --list
```

| 参数 | 默认值 | 说明 |
|---|---|---|
| --ip | both | 4、6 或 both，按地址族独立连接 |
| --services | 全部 | 逗号分隔的固定服务 ID，去重并保留输入次序 |
| --timeout | 8 | 每个服务、每个地址族的请求预算，1–15 秒，包含同源跳转 |
| --jobs | 3 | 并发检测数 1–3，小内存机器建议 1 |
| --json | 默认 | 机器读取，单行 JSON |
| --pretty | 关闭 | 多行缩进，便于手动查看 |
| --list | — | 仅打印服务 ID 数组，不发网络请求 |

支持 netflix、disneyplus、youtube_premium、prime_video、hbo_max、spotify、tiktok、chatgpt、claude、gemini。只对内置 HTTPS 目标发送匿名 GET，最多跟随三次同源跳转。不使用系统代理环境变量、不传账号或 Cookie、不接受自定义 URL。单个响应体按解压后大小限制，Netflix 3 MiB、YouTube 1 MiB、其他 512 KiB。返回 truncated=true 表示只分析了前缀。

## Agent 调用约定

Agent 0.3.0 使用固定路径、独立参数和清空后的环境启动子进程，在监控循环内非阻塞读取输出。单机同一时刻只启动一个实例。总预算为 ceil(服务数 × 地址族数 ÷ jobs) × timeout + 15 秒，默认全量 71 秒。超时会终止并回收子进程。

- 退出码 0 表示已生成完整报告，具体平台状态需读取 results。参数错误返回 2，诊断信息仅写入 stderr。其他非零退出、超时或 JSON 解析失败按插件异常处理。
- 顶层 schema_version 为 1。checked_at_ms 是开始检测时的 Unix 毫秒时间，duration_ms 是本次用时。results 按服务排列，双栈时先 4 后 6。单项 elapsed_ms 包含解析和读取时间，不能当作网络延迟。
- 插件本身不写缓存。建议由调用方按节点、服务、地址族和插件版本缓存 24 小时，出口变化或手动刷新时重新执行。请勿接到 2 秒一次的指标采集循环。

示例结果片段：

```json
{
  "service": "netflix",
  "ip_version": 4,
  "status": "reachable",
  "reason": "title_metadata",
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

region_hint 可能为空。request_country 为 Netflix 页面中的请求国家，page_gl 和 app_context 来自页面设置，page_locale 和 url_locale 仅表示网站语言或本地化入口。请展示来源，不能据此断言 IP 归属或账号地区。匿名访问不会验证付费播放、完整片库、Premium 购买或 AI 对话权限。平台页面变更时，优先查看 [src/rules.rs](src/rules.rs) 和 [src/main.rs](src/main.rs) 的服务地址。

## 开发

```sh
cargo test --locked
cargo test --locked --test cli -- --ignored  # 仅显式开启时访问公网
cargo build --release --locked
```

Linux 静态发布可使用 x86_64-unknown-linux-musl 或 aarch64-unknown-linux-musl 目标。交叉构建还须准备匹配的 C 编译器与链接器供 TLS 依赖使用。依赖版本已锁定在 Cargo.lock。

## 签名发布


新版本由持有发布私钥的维护者完成以下步骤。

1. 更新插件版本与 `plugins/media/manifest.json`，构建 Linux x86_64 和 aarch64 程序。将每份程序按 `nodepulse-media-linux-<架构>` 命名，同步到 `plugins/media/dist/` 和 `server/public/plugins/media/`。更新清单内对应的 `bytes` 和 `sha256`。打包工具会生成 `SHA256SUMS`。
2. 在发布者本地执行下面的命令。`--sign` 核对两份程序、大小与摘要，按平台写入清单签名。`--verify` 独立复核。签名覆盖插件 ID、版本、报告协议版本、平台、字节数和摘要，编码见[插件标准](../../docs/plugin-standard.md#发布包与签名)。

   ```sh
   ```

3. 确认通过后，按[GitHub 发布流程](../../docs/github-releases.md)将签名清单与对应程序发布到 `nodepulse-media-v<版本>` 标签，核验后再部署匹配的 Worker 目录。Agent 使用构建时固定的公钥，后续兼容版本应沿用相同的签名密钥。

