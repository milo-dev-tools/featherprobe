# FeatherProbe 面板接入指南

**所有面板都会自动接入官方服务。** 登录后，面板同步公告、轮播广告、面板版本和插件目录，并检查可用更新。安装或升级仍需管理员确认。[首次安装统计](#安装数量与隐私边界)单独选择，默认不勾选。

[在线接入文档](https://console.featherprobe.com/integration) · [插件目录接入](#插件目录接入) · [完整插件 JSON 示例](project-plugins.example.json) · [社区插件投稿](#社区插件投稿)

## 部署和接入

无论通过 GitHub 快速部署、直接连接仓库还是使用 Wrangler，新装和升级后的面板均使用固定地址 `https://console.featherprobe.com`。无需配置服务密钥。新版忽略旧变量 `PROJECT_URL`，删除该变量也不会停止同步。现有站点需先[更新面板](operations.md#更新面板)，无需重装 Agent。

登录后可在「设置 → 面板偏好 → 公告与版本更新」分别查看「公告与面板更新」「插件目录」的状态。

| 查看内容 | 操作 |
| --- | --- |
| 官方公告 | 打开「仪表盘」查看当前生效的公告。若刚关闭了该条公告，重新加载页面即可恢复。 |
| 面板与 Agent 版本 | 在「设置 → 面板偏好」点击「检查更新」。面板从官方服务读取面板版本，从 GitHub 获取 Agent 签名发布信息。 |
| 已装插件的新版本 | 在「插件商店」点击「刷新目录」，选择目标服务器，查看「可更新」提示。核对目标节点和版本后点击「确认更新」。 |

官方服务暂时不可用时，节点监控和终端仍可独立运行。目录同步失败时，商店会提示使用上次验证的目录或面板内置目录。

## 安装数量与隐私边界

首次安装向导要求阅读并勾选同意《FeatherProbe 羽毛探针软件许可协议》1.0，可在当前页面查看本站 `/LICENSE.txt` 全文。**参与安装统计**是独立选项，默认不勾选。保存成功后，面板在自己的 Hub 中记录协议版本、接受时间和是否参与统计。「设置 → 面板偏好」显示当时的选择，无法据此判断统计是否送达。

仅在主动勾选且首次设置成功后，浏览器才会通过本地沙箱尝试向 `https://console.featherprobe.com/api/install` 发送一次 POST 请求。请求正文只有三个字段。

| 字段 | 内容 |
| --- | --- |
| `install_hash` | 用 32 字节随机数生成安装标识，对该标识计算 SHA-256，输出 64 个小写十六进制字符 |
| `installed_at` | 首次安装时间，Unix 时间戳，单位为毫秒 |
| `version` | 首次安装时的面板版本 |

请求使用 `Origin: null`，不携带面板域名、Cookie 或 `Referer`。网络服务仍会处理连接 IP，安装统计不保存 IP 或域名。发送失败不重试，不阻塞安装。旧站升级或使用 `ADMIN_PASSWORD` 跳过向导均不补报。

**即使不参与安装统计，面板 Worker 也会请求官方服务。** 目录与内容同步请求拒绝跳转，不转发浏览器 Cookie、面板凭据、节点资料或已装版本。Cloudflare 可在这些请求中自动添加 [`CF-Worker` 请求头](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-worker)，其中可能包含 Worker 所属域名。安装统计不使用这条请求路径。

## 社区插件投稿

作者按[社区投稿要求](community-plugins.md)提交源码 PR。通过公开接口查询上次同步的审核进度，将 `123` 替换为 PR 编号，无需登录。

```sh
curl -i -sS https://console.featherprobe.com/api/submissions/123
```

接口成功时返回 `number`、`sha`、`ci`、`decision`、`reviewed_at`。请核对 `sha` 与 PR 当前提交是否相同。`ci` 是自动检查结果，`decision` 为 `pending`、`blocked`、`changes` 或 `approved`。HTTP 404 和“暂未同步该投稿”表示当前没有对应记录。

## 插件目录接入

目录与 `/api/feed` 相互独立。面板 Worker 请求官方服务的 `GET /api/plugins`，不需要密钥或域名参数。浏览器登录后请求自己面板的同名接口，返回结构见[面板处理顺序](#面板处理顺序)。

### Worker 请求示例

目录仅返回已上架且与请求版本兼容的插件。支持分地区测速 0.2.0 的面板发送 `X-FeatherProbe-Catalog: 4`。0.2.0 上架期间，使用 `3`、省略请求头或传入未知值的客户端会收到其余插件的目录。0.1.0 仍在架时，两种目录都包含它。已下架版本不会自动恢复，节点上已安装的 0.1.0 仍可使用。

响应包含 `Vary: X-FeatherProbe-Catalog`。服务端按实际返回的插件列表计算 `revision` 和 `ETag`。客户端应按请求头的值分别保存已验签的快照和对应的 `ETag`。

以下命令可直接查看响应头和公开目录。开发面板时可参考 [Worker 目录客户端](../server/src/project-catalog.js) 和[验签代码](../server/src/plugin-release.js)。

```sh
curl -i -sS -H 'X-FeatherProbe-Catalog: 4' https://console.featherprobe.com/api/plugins
```

### 响应格式

成功返回 JSON 完整快照，最大 1 MiB。[下载四个插件的完整响应样例](project-plugins.example.json)，可在面板单测中直接导入，包含真实签名与原始描述。下方为空目录响应。

```json
{"schema_version":1,"revision":"4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945","plugins":[]}
```

`revision` 是 `JSON.stringify(plugins)` 的 UTF-8 字节的 SHA-256，以 64 位小写十六进制表示。响应头 `ETag` 为带双引号的修订值，兼容边缘压缩后附加的 `W/` 前缀。目录最多 200 条，ID 唯一。摘要用于核对内容，插件还须逐项验签。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id`、`version` | string | 例如 `featherprobe-load`、`0.2.0`。版本按三段非负整数比较 |
| `standard_version` | string | `1.1` 为通用插件，`1.0` 仅适用于 `featherprobe-media` |
| `name`、`description` | string | 商店标题和纯文本简介，分别最多 64 和 240 字符 |
| `category` | string | 展示分类，取 `network`、`system`、`media` 或 `tools`。官方硬件测评固定为 `benchmark` |
| `icon` | string | 备用图标键，取 `activity`、`network`、`globe`、`cpu`、`hard-drive`、`server`、`gauge`、`puzzle`（按分类）或 `media` |
| `icon_sha256`、`icon_signature` | string | 社区图标的可选摘要和分离签名，必须同时出现。目录中不含 SVG 正文 |
| `featured`、`sort_order` | boolean、integer | 推荐状态和 0 至 9999 排序值 |
| `min_agent_version` | string | 目录声明的最低 Agent 版本，只能提高原要求。面板仍需核对实际能力、授权和架构 |
| `release_url` | string | 固定仓库的 GitHub Release 页面，仅供用户查看 |
| `descriptor_json` | string 或 null | 通用插件签名原文。解析外层 JSON 后直接使用 UTF-8 编码，保留缩进和末尾换行 |
| `descriptor_sha256`、`descriptor_signature` | string 或 null | 通用插件原文 SHA-256 和 Ed25519 签名，分别为 64、128 位小写十六进制 |
| `manifest` | object 或 null | Media 专用清单。通用插件此字段为 null，从已验证的 `descriptor_json` 中读取 manifest。Media 的三个 descriptor 字段均为 null |

### 面板处理顺序

登录后或打开商店时，浏览器请求面板自己的 `GET /api/plugins`。商店或服务器插件页可见时，面板还会定期检查目录。手动刷新使用 `GET /api/plugins?refresh=1`。正常响应在当前 Hub 实例内缓存 5 分钟，失败后 30 秒可重试。

响应中的 `plugins`、`supported` 保留本地执行清单与能力，`project.entries` 提供商店展示信息，`project.status` 表示同步结果。

通过验签且符合 v1.1 通用执行器的插件可在目录刷新时动态登记。Hub 在本地 SQLite 保存最多 200 份动态版本凭证，休眠恢复后再验签。`previous` 提供已替换的旧清单，只有 ID、版本和描述摘要与实机相符时才能使用。新安装和更新要求目录状态为 `ok`，动态版本最低 Agent 为 0.8.1。目录下架或不可用时暂停动态安装，保留已登记版本的管理。Media 专用适配器或新增协议能力仍需发布相应代码。

1. 建议每 5 分钟同步一次，支持手动刷新。保留上次响应的 `ETag`，下次按原值发送 `If-None-Match`。收到 304 时复用上次快照。超时、非 200/304、超限、未知协议版本或验签失败时保留上一份可信目录，首次失败可使用随面板发布的本地目录。成功返回空数组表示全部下架。
2. 通用插件先用随面板发布的 [通用公钥](../plugins/generic-release-key.hex) 验证 `featherprobe-plugin-v1.1\n` 加原文的 Ed25519 签名，并独立核对原文 SHA-256。禁止重新序列化后验签。通过后解析原文，校验 ID、版本、参数、权限、资源限制与报告定义。可调用 [genericManifest](../server/src/plugin-contract.js) 构造面板条目，传入 `{...JSON.parse(p.descriptor_json), descriptor_sha256: p.descriptor_sha256}`。完整约束见[插件标准](plugin-standard.md)。
3. Media 使用面板内置适配器和 [Media 公钥](../plugins/media/release-key.hex)。Media 只有产物签名，需固定本地参数、权限和限制。两个协议均需验证 Linux x86_64、aarch64 产物签名，并与外层 ID、版本和目标架构核对。签名消息为 `featherprobe-release-v1\n{id}\n{version}\n1\n{platform}\n{bytes}\n{sha256}\n`，其中 platform 为 `linux-x86_64` 或 `linux-aarch64`。公钥始终来自本地信任配置。
4. 将商店文案、推荐和排序独立于执行清单保存。禁止用展示字段覆盖签名参数、权限、下载地址或适配器。安装和更新仍由管理员确认，Agent 自行选择 GitHub 固定版本并校验文件。下架后停止提供新安装，保留已安装插件的本地管理和卸载能力，禁止自动卸载或降级。

社区条目另带 `community_json` 原文和 `community_signature`。用通用公钥验证 `featherprobe-community-v1\n` 加原文的签名，核对固定社区仓库、PR、作者、提交、版本和描述摘要。只使用通过校验的信息生成作者及源码链接。

`benchmark` 分类仅供官方硬件测评使用。运行 0.2.0 需要 Agent 0.12.0 或更高版本并声明 `plugin_benchmark_v1`。安装与启用后仍需[每次运行确认](plugin-standard.md#73-硬件测评逐次确认)。

### 社区图标

面板通过同源 `GET /api/plugin-icons/{sha256}.svg` 按需加载图标。目录只传摘要与签名，公开报告不含 SVG 正文。

面板使用通用发布公钥验证 `icon_signature`。签名输入为以下三个 UTF-8 文本行，每行以 LF 结束，两个摘要都使用小写十六进制。第二行使用 `community.json` 的 `body` 原始字符串计算。

```text
featherprobe-plugin-icon-v1
{sha256(community_json)}
{icon_sha256}
```

面板只请求已通过签名校验的摘要。取图时不携带浏览器 Cookie、节点资料或分享令牌。响应必须是最多 16 KiB 的 SVG，摘要必须一致。面板通过 `img` 显示图标，加载失败时自动回退到内置图标。Agent 不参与图标请求。

## 图片广告与轮播

面板服务端请求 `GET /api/feed`。每个位置在顶层 `entries` 最多占一项。**顶层广告本身是第一张**，`slides` 只包含同位置的后续广告，最多 4 条。只有一张时省略 `slides`。旧版面板仍可读取首条标题、说明和链接。下例为演示数据，图片请使用接口实际返回的路径。

```json
{
  "entries": [
    {
      "kind": "ad", "target": "overview",
      "title": "云服务器体验", "text": "查看体验计划",
      "link": "https://example.org/cloud",
      "sort_order": 0, "duration": 6, "start": null, "end": null,
      "revision": "ff91beb1-231d-4497-8317-f87f01f93f46",
      "image": "/api/ad-images/ff91beb1-231d-4497-8317-f87f01f93f46",
      "slides": [
        {
          "kind": "ad", "target": "overview",
          "title": "网络测速", "text": "", "link": "https://example.org/speed",
          "sort_order": 10, "duration": 8, "start": null, "end": null,
          "revision": "661b1482-3bb6-4757-aab3-4e80b48aa397"
        }
      ]
    }
  ]
}
```

| 字段 | 面板接入约定 |
| --- | --- |
| `target` | `overview` 和 `plugins` 分别维护独立轮播。只接受与首条相同位置的广告 |
| `image` | 可选。相对路径固定为 `/api/ad-images/{revision}`。缺失、加载失败或校验失败时展示标题和说明 |
| `duration` | 当前广告的停留秒数，整数 3 至 60，缺省 6。仅一条时无需计时 |
| `sort_order` | 0 至 9999，默认 0。接口已排好序，直接按返回顺序展示 |
| `revision` | 每条广告独立的修订标识。编辑、更换图片或重新发布都会改变，用于刷新缓存 |
| `start`、`end` | 毫秒时间戳或 `null`。开始时间包含在内，结束时间不包含在内。缓存期间也要移除已到期项 |

### 面板展示约定

1. 先按位置取首条广告，组合为 `[first, ...(first.slides ?? [])]`。逐条校验文本、链接、排期和图片路径，保留有效项。旧内容没有新增字段时按一条文字广告处理。
2. 按当前项的 `duration` 计时，到时切换到下一项，末项回到第一项。只有一项时静态展示，无有效项时隐藏。更换视图、刷新数据或退出登录时清理旧计时器。建议支持暂停和手动切换。
3. 由面板服务端向官方服务请求 `GET /api/ad-images/{revision}`。仅允许当前目录中广告自身的修订标识，重新构造同源路径，拒绝跳转。无需密钥、域名、Cookie 或节点参数。成功返回 `image/jpeg`，限制 192 KiB。未生效、撤回、过期、等待展示、图片已删除或修订标识已变化时返回 404。
4. 浏览器从面板同源地址加载图片。面板不回传曝光或点击，外链仅在用户点击后打开。

## 内容与更新规则

面板服务端发送 `GET /api/feed`，无需密钥和请求参数。响应为 `{"entries":[]}`，空数组表示当前没有展示内容。每条记录都有 `kind`、`title`、`text`、`link`、`revision`，其中 `revision` 是单条内容的修订标识。面板应按 `kind` 区分以下字段。

| 类型 | 展示位置或组件 | 其他字段 |
| --- | --- | --- |
| `ad` | `target` 为 `overview` 或 `plugins` | 图片、停留时间、排序、排期和后续广告见[图片广告与轮播](#图片广告与轮播) |
| `notice` | 总览公告，无 `target` | 排期同广告，`link` 可以为空字符串 |
| `release` | `target` 为 `panel` 或 `agent` | `version` 为三段式版本号，`link` 指向发布页 |

首页广告和公告独立展示，单独发布或撤回其中一项不影响另一项。关闭广告仅在本次页面会话中隐藏该组广告。登录、刷新页面、切回面板标签页或点击「检查更新」时，面板会跳过内容缓存，重新获取发布列表。页面保持可见时约每分钟检查一次，检查失败后约 30 秒重试。切到后台时暂停轮询，已到期的内容仍按排期隐藏。

Agent 版本由面板独立从 [GitHub 签名发布](github-releases.md#agent-更新清单)获取。项目服务的 Agent 发布信息仅用于补充同版本说明。面板在本地比较版本并列出可更新的节点，由管理员按[升级步骤](../README.md#升级-agent)操作。服务异常时隐藏远程内容，节点监控和终端保持独立。

## 开发和验证

在 `server/` 运行 `npm ci` 后执行 `npm run test:project`，并按[面板自测说明](../server/README.md#自测)验证 UI。测试环境使用模拟服务。
