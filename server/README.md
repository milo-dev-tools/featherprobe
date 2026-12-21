# NodePulse 服务端 + 面板

Cloudflare Worker + 单个 Durable Object（`Hub`，`idFromName("hub")`，单用户 MVP）
+ 同源静态面板（`public/`，vanilla JS，无构建步骤；xterm.js 本地 vendored 在
`public/vendor/`，无 CDN 依赖）。

Agent 出站 WSS 连 `/ws/agent` 上报指标；浏览器面板经 `/ws/browser` 实时看
卡片/详情曲线/终端/分享卡。协议细节见仓库根 README（coordinator 整合）与
`src/index.js` 头部注释。

## 本地开发

```bash
cd server
npm install
cp .dev.vars.example .dev.vars   # 填本地 ADMIN_PASSWORD / SESSION_SECRET
npm run dev                      # wrangler dev --local，http://127.0.0.1:8787
```

打开面板，用 `.dev.vars` 里的 `ADMIN_PASSWORD` 登录 → 添加服务器 →
复制一键安装命令到 VPS 执行（或手动运行 Agent）。

## 自测

```bash
npm run dev          # 终端 1
npm run test:e2e     # 终端 2：模拟 Agent 跑通 登录→建服→hello/metrics→
                     # 多终端路由/限额/重连回放→history→删除 全流程（47 项断言）
```

测试脚本 `tests/e2e.mjs` 默认连 `http://127.0.0.1:8787`、口令
`test-password-change-me`（与本地测试 `.dev.vars` 对应），可用
`BASE_URL` / `ADMIN_PASSWORD` 环境变量覆盖。一次真实运行记录见
`TEST-OUTPUT.txt`。

## 部署到 Cloudflare

需要自己的 Cloudflare 账号（免费计划即可，DO SQLite 免费层可用）：

```bash
cd server
npm install
npx wrangler login
npx wrangler secret put ADMIN_PASSWORD    # 面板管理员口令
npx wrangler secret put SESSION_SECRET    # 会话签名密钥，建议 32+ 位随机串
npm run deploy                            # wrangler deploy
```

`wrangler.toml` 已含：Worker 入口、静态资源（`public/`，`run_worker_first`）、
Durable Object binding 与 `new_sqlite_classes` migration。部署后把域名绑到
Worker（或用 `*.workers.dev`），Agent 的 `--server` 地址即该域名。

注意：

- secrets 只用 `wrangler secret put` 设置，不要写进 `wrangler.toml` 或提交 `.dev.vars`（已 gitignore）。
- 一键安装命令形如 `curl -fsSL https://<域名>/install.sh | sudo bash -s -- --server https://<域名> --id <id> --token <token>`；`install.sh` 副本在 `public/install.sh` 同源托管，与仓库根 `install.sh` 保持同步；Agent 二进制在 `public/agent/nodepulse-agent-<x86_64|aarch64>`（静态 musl，+ `.sha256`）同源托管，脚本默认从面板域名推导下载并校验哈希，更新二进制后重新生成 `.sha256` 再 deploy。
- 每台服务器的 token 只在创建时明文返回一次，服务端仅存 SHA-256 hash；丢了只能删掉重建。
- 终端默认逐台关闭，在详情页开启（有安全确认）后才能新建；多开上限每台
  4 个、总共 16 个，超限面板有中文提示。关权限/删服务器会关掉该台全部会话。

## 设计要点

- **WebSocket Hibernation**：`ctx.acceptWebSocket` + tags（`agent` / `agent:<id>` /
  `browser`）+ `serializeAttachment`（浏览器 attachment 存订阅的
  `term_sessions` 与待回放 `pending_replays`），休眠唤醒后靠 attachment +
  SQLite 注册表恢复终端路由；无 `setInterval` 保活。
- **多终端会话**：注册表 `term_sessions` 存 DO SQLite；浏览器断开不结束
  会话，重连 snapshot 带注册表、面板自动 `term_attach` 接回并回放 Agent
  侧 64KB 缓冲；Agent hello 带存活会话列表与注册表对账（只清理连接建立
  前创建的行，避免与新建会话竞态）。二进制帧头带 session_id 路由，协议
  细节见仓库根 README。
- **存储**：DO SQLite 三张表 `servers` / `metrics` / `term_sessions`。
  指标降采样入库：每台每 30 秒最多一条，保留 7 天，写入时清理过期。
  最新指标在内存中广播；休眠后 snapshot 用 SQLite 最近一条兜底。
- **鉴权**：`ADMIN_PASSWORD` 登录后发 HMAC 签名、7 天过期的 HttpOnly 会话 cookie；
  `/api/*`（除 login）与 `/ws/browser` 均需会话；Agent 用 Bearer token + `X-Server-Id`。
- **在线判定**：有 Agent WS 连接即在线，断开即推送 offline。
