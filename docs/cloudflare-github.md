# 用 GitHub 部署 FeatherProbe 到 Cloudflare Workers

第一次用，建议走[快速部署](#快速部署)。已有自己的 GitHub 仓库，可以[直接连接仓库](#直接连接仓库)。已在运行的面板请先看[已有站点如何更新](#已有站点如何更新)。

所有部署方式均自动接入[官方服务](project-console.md)，无需设置 `PROJECT_URL`。登录后面板同步公告、广告、面板版本和插件目录，并检查可用更新。安装统计仍可跳过，节点上的 Agent 和插件不会自动升级。

## 快速部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://fun.featherprobe.com/deploy)　[跳过检查，直达 Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/milo-dev-tools/featherprobe)

全程可在浏览器内完成，无需安装命令行工具，也无需单独创建 D1、KV 或 R2。

主按钮先打开 `fun.featherprobe.com/deploy`。浏览器从 GitHub Raw 读取公开的 `wrangler.toml`、`package.json` 和 `.dev.vars.example`。遇到 503、超时等临时故障时，约 5 分钟内最多重试 7 轮，只检查尚未成功的文件。倒计时较长时可以点击「立即重试」。文件缺失或内容不符时，页面会停下并提示检查。检查通过后自动跳转至 Cloudflare，此时尚未创建资源。

检查页不收集密码或令牌，向 GitHub 请求文件时不带 Cookie。访问检查页和下载文件时，对应服务会处理连接 IP。你也可以随时选择「直接打开 Cloudflare」。

1. 点击上方按钮并登录 Cloudflare。在「Git 帐户」选择自己的 GitHub 账号，建议勾选「创建专用 Git 存储库」，将副本设为私有。
2. 填写一个在你的 GitHub 和 Cloudflare 账号中都未使用的项目名称。保留默认构建和部署命令。自用面板建议关闭「启用预览构建」。
3. 用密码管理器生成两串不同的 64 位随机字母和数字，分别填入 `SESSION_SECRET` 和 `SETUP_TOKEN`。**先保存安装码 `SETUP_TOKEN`**，首次打开面板还要使用它。
4. 点击「部署」。Cloudflare 会创建仓库副本，写入项目名，配置 Workers Builds、两项运行时密钥和独立的 `HUB` 存储绑定。
5. 构建成功后打开新 Worker 的 HTTPS 地址。在「设置管理员密码」页面输入安装码，另设 15 至 128 个字符的登录密码。阅读并同意[软件许可协议 1.0](../LICENSE)后保存。[安装统计](project-console.md#安装数量与隐私边界)默认不勾选。安全模式可暂时跳过，开启终端前需绑定验证器或 Telegram。
6. 进入仪表盘，在「设置 → 面板偏好」检查公告、插件目录和 Agent 发布状态。即使尚未[添加第一台 VPS](../README.md#添加服务器)，也能打开插件商店。初始化成功后可删除 `SETUP_TOKEN`，请保留 `SESSION_SECRET`。

| Worker 运行时密钥 | 用途 |
| --- | --- |
| `SESSION_SECRET` | 会话签名密钥。至少 32 个字符，日常更新时保留原值。 |
| `SETUP_TOKEN` | 一次性安装码。32 至 256 个可见 ASCII 字符，不含空格，必须和会话密钥不同。 |

### 没看到两个密钥输入框怎么办？

如果还停在「克隆存储库」，提示「解析 Wrangler 配置文件时出现问题」，可能是 GitHub 文件下载失败。Cloudflare 会再次读取公开文件，检查页不能清除控制台缓存的错误响应。

- **检查页显示 HTTP 503，或刚才已经报过错**　先等自动重试结束。若仍失败，建议约 5 分钟后重新打开[部署检查页](https://fun.featherprobe.com/deploy)。测试中浏览器曾将 503 缓存 5 分钟，刷新页面仍会读到旧错误。
- **持续失败**　可先在 GitHub 上准备完整的仓库副本，再[直接连接仓库](#直接连接仓库)。请从已连接账号的列表中选取副本。「通过 Git URL 克隆公共存储库」仍会经过模板解析。

如果 Worker 已部署，面板显示「部署配置未完成」，可直接在浏览器补齐密钥。

1. 打开该 Worker 的「设置 → 运行时变量和密钥 → 添加变量」，选择「生产」环境。
2. 添加上表中的两个变量，两行都勾选「密钥」（Secret）。点击「添加 2 个变量并部署」，确认两个值均显示「值已加密」。
3. 回到面板点击「重新检查配置」。看到「设置管理员密码」后，按上面的第 5 步继续。旧版没有检查按钮时，请刷新页面。

「构建变量和密钥」仅供构建使用，Worker 运行时读不到这些值。勿将密钥写进 GitHub、Wrangler 配置或构建命令。

新站请勿设置 `ADMIN_PASSWORD`，否则会关闭首次安装向导。已初始化的站点请保留原有密钥和登录方式，无需重新安装。

## 直接连接仓库

准备一份自己可管理的完整 GitHub 仓库。在 [Cloudflare 控制台](https://dash.cloudflare.com/) 打开 **Workers & Pages → Create application → GitHub**，选择仓库并核对以下设置。

| 设置 | 值 |
| --- | --- |
| 项目类型 | Workers |
| Worker 名 | 默认 `featherprobe`。自定义名称时先同步修改仓库根目录 [wrangler.toml](../wrangler.toml) 中的 `name` |
| 生产分支 | `main` 或自己用于发布的受信任分支 |
| 根目录 | 留空，使用仓库根目录 |
| 构建命令 | 留空，前端静态文件已包含在仓库中 |
| 部署命令 | `npm run deploy` |
| 非生产分支预览 | 自用面板建议关闭，限制可触发部署的分支和人员 |

点击 **Save and Deploy** 后，按[运行时密钥配置步骤](#没看到两个密钥输入框怎么办)完成初始化。

保留整个仓库。`server/src/plugins.js` 会读取 `plugins/media/` 下的清单，只导入 `server/` 会缺少依赖。根目录的 `package-lock.json` 固定 Wrangler 版本，`.node-version` 指定 Node.js 22。日常部署不需要编译 Rust 或运行 `server/` 内的开发脚本。

## 已有站点如何更新

- **已连接 GitHub**　向自己仓库的生产分支推送变更即可触发构建。官方仓库的提交不会自动同步到你的副本。升级时先审阅并合入需要的变更，检查根目录配置中 Worker 名和绑定是否保留，再查看 Cloudflare 构建结果。
- **原来用 Wrangler 部署**　进入原 Worker 的 **Settings → Builds → Connect**。连接前核对脚本名、域名、`HUB` 绑定、`Hub` 类、迁移记录及所有自定义绑定。根配置启用 `keep_vars` 保留控制台变量，但不会补建你的自定义资源绑定。使用 R2 审计归档或命名环境时，要先把对应配置迁入自己的部署配置。沿用原有密钥与登录方式，已初始化的实例无需安装码。
- **验收**　核对面板地址、已有节点和历史曲线。需要撤销本次发布时，先确认数据格式兼容，再在自己的发布分支回退对应提交并检查新构建结果。详见[更新面板](operations.md#更新面板)。

## 排查

| 现象 | 检查方法 |
| --- | --- |
| 构建提示找不到配置或插件清单 | 检查生产分支包含根目录 `wrangler.toml`、`package.json`、`server/` 和 `plugins/media/`，根目录设置留空。 |
| Worker 名不匹配 | 让 Cloudflare 中的 Worker 名与所连接分支的根配置 `name` 完全相同。 |
| 首次打开提示「部署配置未完成」，旧版可能直接进入登录页并报 `server not configured` | 按[快速部署](#快速部署)核对两项运行时密钥是否齐全、长度合规且值不同。若曾配置 `ADMIN_PASSWORD`，请沿用原登录方式，删除原口令不会重新开放安装。 |
| 忘记安装码 | 仅限尚未初始化的新站，在 Worker 设置中替换 `SETUP_TOKEN` 后重新部署，再输入新值。 |

开发者可在仓库根目录运行 `npm ci` 和 `npm run check:deploy`。该检查会试打包并在本机临时实例中验证首次安装和重新部署，不会发布到 Cloudflare。

Cloudflare 官方文档提供[部署按钮](https://developers.cloudflare.com/workers/platform/deploy-buttons/)、[连接 Git 仓库](https://developers.cloudflare.com/workers/ci-cd/builds/)和[构建设置](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)的详细说明。
