# 用 GitHub 部署 FeatherProbe 到 Cloudflare Workers

第一次用，建议走[快速部署](#快速部署)。已有自己的 GitHub 仓库，可以[直接连接仓库](#直接连接仓库)。已在运行的面板请先看[已有站点如何更新](#已有站点如何更新)。

所有部署方式均自动接入[官方服务](project-console.md)，无需设置 `PROJECT_URL`。登录后面板同步公告、广告、面板版本和插件目录，并检查可用更新。安装统计仍可跳过，节点上的 Agent 和插件不会自动升级。

## 快速部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/milo-dev-tools/featherprobe)

1. 登录 Cloudflare，选择自己的账号，按提示连接 GitHub。Cloudflare 会把完整仓库复制到你的 GitHub 账号，并为这份副本配置 Workers Builds。建议将个人副本设为私有。
2. 选择一个未占用的 Worker 名。保留 `HUB` 绑定和默认部署配置。面板使用一个 SQLite Durable Object 存储数据，静态页面随 Worker 发布。基础部署无需单独创建 D1、KV 或 R2。
3. 用密码管理器分别生成两串不同的 64 位随机字母和数字，填入下表对应的 **Secret**。也可以在本机运行两次 `openssl rand -hex 32`。务必先保存安装码，部署后需要用到。
4. 点击 **Deploy**。打开生成的 HTTPS 地址，输入 `SETUP_TOKEN`，设置 15 至 128 个字符的管理员密码。阅读并勾选同意[软件许可协议 1.0](../LICENSE)后保存。[安装统计](project-console.md#安装数量与隐私边界)单独选择，默认不勾选。安全模式可选，建议绑定验证器或 Telegram。完成后可删除 `SETUP_TOKEN`，保留 `SESSION_SECRET`。
5. [添加第一台 VPS](../README.md#添加服务器)。Agent 和插件从 GitHub Releases 下载，部署面板不会自动安装或升级 VPS 上的程序。

| Worker 运行时密钥 | 用途 |
| --- | --- |
| `SESSION_SECRET` | 会话签名密钥。至少 32 个字符，日常更新时保留原值。 |
| `SETUP_TOKEN` | 一次性安装码。32 至 256 个可见 ASCII 字符，不含空格，必须和会话密钥不同。 |

如果部署页面没有提示填写密钥，可先完成部署。进入新建 Worker 的 **Settings → Variables and Secrets**，补齐 `SESSION_SECRET` 和 `SETUP_TOKEN`，类型均选 **Secret**。保存并部署后，回到面板点击「重新检查配置」。旧版没有此按钮时，请刷新页面。**Builds → Build variables and secrets** 仅供构建使用，Worker 运行时读不到这些值。勿将密钥写进 GitHub、Wrangler 配置或构建命令。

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

点击 **Save and Deploy** 后，按[快速部署](#快速部署)配置运行时密钥并完成初始化。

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
