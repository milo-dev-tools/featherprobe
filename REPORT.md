# NodePulse MVP 实测报告

日期：2026-12-21。环境：x86_64 Linux（Ubuntu 24.04），node v24.22.1，
Rust stable 1.100.1（rustup minimal，装在 ~/workspace/.rustup + .cargo），
wrangler 4.176 本地 dev。服务端已部署到用户 Cloudflare 账号：
https://nodepulse.xiaoyez520.workers.dev （Worker+DO+secrets 已设）。

## 实测数字

| 项 | 结果 |
|---|---|
| Agent 二进制大小（strip 后，静态 musl） | x86_64 1,681,520 字节 / aarch64 1,453,712 字节 |
| Agent RSS（指标上报中） | 约 3,100–3,200 kB（约 3.1 MB），/proc/<pid>/status VmRSS |
| Agent RSS（开 3 个终端） | 3,496 kB（3.41 MB，Agent 自测） |
| Agent RSS（开 4 个终端） | 3,480 kB（3.40 MB，全链路测试） |
| Agent RSS（经 HTTP CONNECT 代理连已部署服务端） | 3,916 kB（约 3.8 MB） |
| 目标 | RSS < 8 MB ✅（多终端约 3.4 MB） |

Agent 依赖：tungstenite（rustls）+ serde/serde_json + libc，无 tokio，
主线程独占 WS + PTY 读线程。发布版为静态 musl（cargo-zigbuild 交叉构建），
`file` 显示 statically linked、`ldd` 显示 not a dynamic executable，
不依赖系统 glibc 版本；实测 RSS 约 1.9 MB（经代理连已部署面板）。

## 端到端测试（全部真跑）

### 1. 全链路：两个真实 Agent + wrangler dev 服务端（多开终端）

命令：

```bash
cd server && npm run dev     # 127.0.0.1:8787
node tests/e2e-full.mjs
```

结果 21/21 通过，覆盖：两台服务器各跑真实 Agent；同台开 2 个终端 +
另一台 1 个共 3 会话，输出互不串扰；后台会话跑 3 秒循环期间操作其他
终端，输出完整；开 4 个终端 RSS 3,480 kB；每台第 5 个终端被拒（中文
上限提示）；浏览器断开期间命令继续跑，重连 snapshot 列出存活会话、
attach 回放断开期间输出并可继续输入；手动关闭一个不影响同台其他会话；
实时 metrics 推送与 history 降采样。

### 2. 服务端自测（模拟 Agent）

`server/tests/e2e.mjs`，47 项断言全过，覆盖鉴权、建服 token 与终端默认
关、错 token 401、上下线推送、多会话帧路由（同台双开 + 第二台）、
每台 4 个与总共 16 个双重上限拒绝、浏览器断开重连 snapshot 注册表 +
attach 回放帧（attach_id 前缀剥离）+ term_attached、手动关闭只关一个、
关终端权限 term_close_all 全关且不影响其他服务器、shell 退出通知、
history 降采样、删除、登出。留档：server/TEST-OUTPUT.txt。

### 3. Agent 自测（本地 WS 测试服务端）

`python3 agent/tests/test_agent.py`，ALL PASS：握手头校验、hello 字段、
连续 metrics 数值合理、ping→pong、双终端路由隔离与真实执行、per-session
resize、3 终端 RSS 3,496 kB、第 5 个终端限额拒绝、attach 回放
（replay flag + attach_id）、shell 退出只通知该会话、断线重连 hello
列出存活会话且回放+继续输入、日志无 token；另含带认证 HTTP CONNECT
代理穿越阶段（本地代理校验 CONNECT 目标与 Proxy-Authorization，日志无
代理凭据）。`cargo test` 3 项单元测试（代理 URL 解析、base64、目标解析）
全过。留档：agent/TEST-OUTPUT.txt。

### 4. 已部署服务端实测（真实 Cloudflare 域名 + 代理出站）

本 VM 直连外网 TLS 被拦截，Agent 经环境 `HTTPS_PROXY`（带认证的 HTTP
CONNECT 代理）连接 https://nodepulse.xiaoyez520.workers.dev：日志
`connecting via HTTP proxy …:3128` 后 `connected`；面板 API 显示演示节点
「演示节点 · Milo 云端」online=true，hello 为真实主机
（htch-runtime / Ubuntu 24.04.5 LTS / 4 核），latest 指标为真实采集
（cpu_pct、内存、负载、uptime 均正常更新）。Agent RSS 3,916 kB。
这同时验证了 wss（rustls+webpki-roots）对真实 Cloudflare 域名的证书链。

## 设计要点

- 单 Hub Durable Object（单用户 MVP），WebSocket Hibernation API
  （ctx.acceptWebSocket + serializeAttachment 存浏览器终端订阅/待回放表，
  休眠唤醒后路由不变），无 setInterval 保活，空闲不计 duration。
- 多开终端：每台最多 4 个、总共 16 个（服务端+Agent 双重校验）；二进制
  帧头 `[version][flags][sid_len][session_id][payload]` 路由，flags bit0
  为回放帧。会话注册表存 DO SQLite `term_sessions`；shell 与每会话 64KB
  回放缓冲活在 Agent 进程，浏览器断开、切换服务器、Agent WS 重连都不
  结束会话（hello 带存活列表与注册表对账，只清理连接前创建的行防竞态），
  重连 attach 回放最近输出；手动关标签、shell 退出、10 分钟无输入/输出、
  关权限/删服务器（term_close_all）才结束。面板底部多标签 Dock，后台
  标签新输出有提示点，定版视觉不变（浅灰底+单色层次+真毛玻璃）。
- 存储 DO SQLite：servers（token 只存 SHA-256 hash、terminal_enabled 默认 0）、
  metrics 降采样（每台 30 秒一条、保留 7 天）、term_sessions 注册表。
  D1/R2 MVP 未用，未硬加。
- 鉴权：ADMIN_PASSWORD 登录 + HMAC 签名 HttpOnly 会话 cookie；
  Agent Bearer token + X-Server-Id。
- 面板与定版原型一致：白底玻璃卡片、4 列紧凑卡、详情曲线、深色玻璃
  xterm 终端、分享卡 canvas 导出 PNG（可隐藏主机名/IP）、空状态添加指引、
  无模拟数据。xterm.js 与 uPlot 1.6.32（约 50KB）本地 vendored，无 CDN；
  卡片 sparkline/详情趋势图由 uPlot 渲染（纵轴 padding、DPR、resize、
  详情双轴+tooltip，实例复用 setData 不重建）。
- install.sh 支持环境变量与 --server/--id/--token 两种形式，写 systemd
  服务（MemoryMax=64M 兜底），副本在 server/public/install.sh 同源托管。

## 部署状态

服务端已部署（见上），面板可直接登录查看演示节点。把真实 VPS 接入还差：

1. 面板添加服务器，把一键命令拿到 VPS 执行；二进制已随面板同源托管
   （`/agent/nodepulse-agent-<x86_64|aarch64>` + `.sha256` 校验，install.sh
   默认从面板域名推导下载地址，NODEPULSE_DOWNLOAD_URL /
   NODEPULSE_BINARY 仍可覆盖）。更新 Agent：重建后覆盖
   `server/public/agent/` 下二进制并重新生成 `.sha256`，再重新 deploy。
2. 需要终端的服务器在详情页逐台开启（演示节点终端默认关）。

## 已知限制

- 代理只支持明文 HTTP CONNECT（可带 Basic 认证）；https:// 与 socks5://
  代理不支持。NO_PROXY 为基本匹配（域名后缀/可选端口/`*`），不做 CIDR。
- Agent 二进制为 x86_64 / aarch64 静态 musl，面板同源双架构发布，
  不依赖 glibc 版本；其他架构 install.sh 明确报错，自备二进制可用
  NODEPULSE_BINARY 安装。
- 终端 10 分钟空闲超时、TCP keepalive 长时行为未实际等待验证（逻辑已实现）；
  回放缓冲每会话 64KB，超出的早期输出不回放（面板 scrollback 5000 行）。
  Agent 进程本身重启/被杀时其终端会话随之结束（重连 hello 对账清理）。
- 首帧 metrics 的 cpu_pct / 网络速率可能为 0，第二帧起正常。
- 单用户单 Hub；history 单次最多 10000 点；token 丢失只能删服重建。
- 未做：多用户/权限、Passkey、终端端到端加密、
  Agent 自动更新、分享卡服务端托管（当前前端 canvas 生成）。

## 2026-12-21 晚：原型对齐 + 分组/告警/TOTP

- 面板按定版原型重做：左侧导航（总览/服务器/终端/告警/分享卡片/设置+
  Agent 占用卡）、服务器总览标题、4 张统计卡、全部节点区（筛选 pill+
  排序）、信息密集节点卡、移动端底部导航；全部真实数据（无地区/IP 字段，
  用主机名/架构/核数/内存/OS；Agent 内存卡为实测 3–4 MB 并标注）。
  截图 panel-screenshot.png（本地 dev + 真实 Agent + 分组数据）。
- 分组：servers.group_name 迁移兼容已部署数据；创建/PATCH/列表 API；
  面板分组分区（未分组单独一区），添加与详情均可改分组。
- 告警：Telegram + Webhook，阈值/冷却可配，离线用 DO alarm（约 1 分钟
  宽限），恢复通知免冷却；密钥 API 掩码回显。
- TOTP：RFC 6238，本地二维码，开启需验证码确认，关闭需口令+验证码，
  登录第二步，防重放；部署后默认关闭，由用户在设置页自行开启。
- 测试真跑：新功能 e2e 27/27（mock TG/Webhook 验请求体、阈值+冷却、
  离线/恢复、TOTP 开启→登录→防重放→关闭全流程）；服务端 47/47；
  全链路 21/21。已重新部署，演示节点保留在线，TOTP/告警均为关闭态。
  注：DO 代码更新需等旧实例长连接断开后才切换（实测约 1 分钟）。

## 2026-12-21 晚：地区/IP/运营商 + 延迟实测

- 地区/IP/运营商：Agent 连 /ws/agent 时 Worker 从 request.cf
  （country/city/region/colo/asn/asOrganization）+ CF-Connecting-IP
  取真实网络身份，经内部头注入 DO（客户端自带同名头先剥离防伪造），
  存 servers.net_json（迁移兼容已部署数据），snapshot/API/server_online
  推送均带 net。卡片显示国家代码 chip + 城市, 国家 · IP · AS号 运营商
  （过长截断+title），第二行保留主机名/核数/内存/OS；详情含地区/IP/
  运营商/CF 节点；搜索可搜 IP/地区/运营商/AS 号；分享卡隐藏开关同时
  隐藏主机名/IP/地区/运营商。本地 dev 无 cf 时降级为架构/主机名/规格行；
  本地测试用 NP_SIMULATE_NET（仅 localhost 生效）模拟 cf 注入。
- 延迟：Agent 连接后约 0.3 秒首 ping、之后每 30 秒 ping→服务端 pong，
  RTT 随 metrics 上报 latency_ms（入库 metrics.latency_ms，history 亦带）；
  卡片/详情/分享卡显示，旧 Agent 无字段显示 —。2 帧/30 秒，DO 休眠
  计费可忽略。
- 测试真跑：服务端 e2e 53/53（cf 注入/持久化、ping/pong、latency
  透传与非法值拒绝）；features 27/27；全链路 23/23（真实 Agent 带
  net 字段 + latency_ms=0.8ms 本地）；Agent 自测 ALL PASS（含 RTT ping
  与 latency_ms=0.3ms 本地）；cargo test 3/3。截图已更新
  panel-screenshot.png（本地 dev + 真实 Agent，卡片 JP chip/地区/IP/
  AS/延迟齐全）。
- 已重新部署 https://nodepulse.xiaoyez520.workers.dev 。注：DO 代码
  更新需旧实例长连接断开后切换，本次停演示 Agent 约 45 秒再重连后
  新字段生效。演示节点实测（经本机 egress 代理出站）：East Los Angeles,
  US · IPv6 出口（前两段 2606:54c1）· AS13335 Cloudflare, Inc. ·
  colo LAX · 延迟约 82ms（81.5–82.6ms 两次采样）· 在线，Agent RSS
  约 3.9MB（经代理）。nmn 节点未接入（离线、无 net，属正常）。

## 2026-12-21 晚：告警消息卡 + 国旗 + 终端滚动隔离

- 告警中心：新增 DO SQLite `alert_events` 表（迁移兼容已部署数据），
  离线/CPU/内存/磁盘超阈值各维护一条进行中事件（更新当前值与峰值），
  恢复时关闭原事件并新增独立恢复消息卡；保留最近 200 条。事件记录与
  TG/Webhook 通知开关解耦，通知逻辑/冷却不变。API
  `GET /api/alerts?status=active|all&limit=200`，snapshot 与 WS
  `alert_event` 推送同步，侧边栏/移动端徽标为进行中数量。面板左侧
  「告警」进入独立告警视图，卡片含级别、服务器+分组、触发值/峰值/阈值、
  发生时间、持续时长、状态，可筛选进行中/全部、点击进详情，无告警有空状态。
- 国旗 emoji：由国家代码生成 regional indicator（如 US→🇺🇸、JP→🇯🇵），
  节点卡 chip、详情、分享卡、告警卡同步；无国家数据不显示。Windows
  浏览器可能显示字母组合，属平台限制。
- 终端滚动穿透：Dock/抽屉/弹窗 `overscroll-behavior: contain`，终端
  pane 滚轮/触摸事件 stopPropagation，任一浮层打开时 body 背景滚动锁定
  （MutationObserver 覆盖按钮/Esc/遮罩等关闭路径），关闭恢复。
- 验证真跑：features e2e 36/36（事件持久化/筛选/峰值/指标恢复/离线恢复/
  通知关闭仍记录）、服务端 e2e 53/53、全链路 23/23。headless Chrome
  本地模拟多节点截图 panel-screenshot.png（🇯🇵 JP chip）与
  alerts-screenshot.png（4 条进行中卡片），全部视图 6 张含恢复卡，
  移动端告警视图无横向溢出。真实 shell 输出 240 行后滚轮实测：
  页面 scrollY 260 前后不变，xterm scrollTop 3300→2100→3300；
  抽屉/弹窗同样锁定，Esc 后解锁；控制台无错误。
- 已重新部署 https://nodepulse.xiaoyez520.workers.dev
  （Version ID 3c793249-276b-4723-b4fb-b119cf8654ee），生产面板 HTTP 200，
  静态资源已确认含告警中心、国旗与滚动隔离新版代码。部署后验证时本机
  服务重启清除了 /tmp 里的会话 cookie 与演示 Agent 进程/凭据文件，故未能
  再用 API 回读演示节点/nmn/告警与 2FA 开关状态；DO 数据未被部署删除，
  演示 Agent 需用原 token 重新启动才会恢复在线。

## 2026-12-21 晚：vi 底部裁切 + 彩色目录提示符

- vi 底部菜单不显示根因：`.term-pane` 的 10px padding 不被 xterm
  FitAddon 扣除（它只扣 `.xterm` 元素自身 padding），行数多算约一行，
  vi 状态行落到可视区外。修复：padding 移到 `.xterm` 元素；Dock 打开/
  标签切换/窗口 resize 时双帧 fit 后强制同步 `term_resize`；隐藏标签
  attach 不再发送 80x24 默认尺寸覆盖 PTY winsize（attach 尺寸可选，
  服务端/Agent 均保留原尺寸）。headless Chrome + 本地 dev + 真实 Agent
  + 真实 vi 验证：20 行时状态行
  `"/tmp/np-vi-test.txt" 80 lines, 3831 bytes` 完整可见（末行 bottom
  854 < pane bottom 874）；窗口缩到 1080x500 后 18 行重绘，Ctrl-G 状态
  行完整可见。截图 terminal-vi-screenshot.png /
  terminal-vi-resize-screenshot.png。
- 提示符：Bash 以 `bash --rcfile /dev/fd/3 -i` 启动（memfd wrapper，
  无临时文件），wrapper 依次 source 系统 bashrc 与 `~/.bashrc`，仅当
  PS1 仍为系统默认时替换为彩色默认
  `🟢  \u@\h : 🔵  \w \$`（绿/蓝 ANSI 以 `\[ \]` 包裹防换行错位），
  用户自定义提示符优先。`/bin/sh` 用 raw ANSI + `${PWD}` POSIX 展开。
  子进程 argv/envp fork 前构造、`execve` 启动，排除 `NODEPULSE_*`
  凭据并关闭服务 fd；工作目录不自动切换。实测
  `🟢  root@htch-runtime : 🔵  /etc #`，cd 空格目录/cd - 后提示符与
  pwd 一致，双会话目录独立，shell 环境无 NODEPULSE_TOKEN。截图
  terminal-prompt-screenshot.png。
- 验证：Agent 自测 ALL PASS（新增彩色提示符/空格目录/cd -/双会话/
  token 隔离断言）、服务端 e2e 52/52、features 36/36、全链路 23/23。
  musl 双架构静态二进制重建并发布（x86_64 sha256 前 12 位
  0fd1d0ad663f，aarch64 6032d79775e4）。

## 2026-12-21 晚：终端/连接掉线排查与保活韧性（Agent 0.1.1）

### 现象与诊断

用户 VPS 日志：`terminal opened` 后同秒 Agent 报
`session error: read failed: WebSocket protocol error: Connection reset
without closing handshake`，1.9 秒后自动重连成功。

结论：这是一次 TCP RST，不是应用层主动关闭，也不是空闲超时。

- 证据链：① Agent 每 5 秒发 metrics、每 30 秒发应用层 ping，连接从不
  空闲，NAT/中间设备空闲回收解释不通；② 服务端同 serverId 新连接替换
  旧连接用的是 `close(4000)` 优雅关闭帧，Agent 会报
  `server closed connection` 而非 RST；③ 「reset without closing
  handshake」是 tungstenite 对 TCP RST 的表述，来源只能是 CF 边缘、
  中间网络/NAT，或 DO 实例切换（当晚多次部署更新，旧实例长连接被切断
  时正是 RST）；④ 与 `terminal opened` 同秒是巧合量级——终端打开只是
  让用户当时正盯着连接，掉线本身与 PTY 无关（本地复现掐断连接时
  shell 与会话均存活，见下）。
- 可修复项（本次已修）：旧版没有 WS 协议 Ping；应用层 pong 超时只清
  延迟显示、不判定死连接，半开连接要等 TCP keepalive/user-timeout
  （最长约 2 分钟）才重连；浏览器在 Agent 掉线重连后**不自动
  reattach**（`server_online` 不接回标签、`term_sessions` 同步不带
  reattach），断线期间输出不回放、期间敲的输入被服务端直接丢弃，
  且终端区没有任何状态提示——用户感知就是「终端断了」。
- 网络偶发项（修不了、只能快速恢复）：CF 边缘/中间网络偶发 RST、
  部署切换 DO 实例。目标是让它变成 2 秒自愈 + 会话无感接回。

### 修复

- Agent（0.1.1）：每 20 秒发 WS 协议 Ping 帧——CF 运行时自动回 Pong，
  `webSocketMessage` 不被调用、不唤醒休眠 DO（CF 文档
  Durable Objects WebSockets 页确认 control frame 由系统自动响应）。
  应用层延迟 ping 改为精确字符串 `{"type":"ping"}`，服务端
  `setWebSocketAutoResponse` 以精确字符串匹配自动回
  `{"type":"pong"}`，同样不唤醒 DO（该机制只匹配文本消息，与协议
  Ping 是两条独立通道，互为备份：中间设备吃掉协议 Ping 时文本
  ping 仍证明存活）。评估过合并为一条：metrics 每 5 秒本就唤醒 DO，
  双探针计费增量可忽略，保留双份换鲁棒性。任意入站帧刷新看门狗，
  60 秒无入站判定半开并主动重连（退避不变，终端会话不死）；
  `NODEPULSE_WS_PING_SECS`/`NODEPULSE_DEAD_AFTER_SECS` 可调（测试用）。
- 服务端：构造器注册 auto-response（旧 Agent 带 ts 的 ping 不匹配
  精确串，仍走 handler 回 pong，兼容）；`term_attach` 时 Agent 离线
  回 `term_waiting` 而非 error，先订阅再判 Agent，注册表与订阅都保留；
  `webSocketClose`/`webSocketError` 不删终端注册表（原有行为，新增
  断言锁定），error 时回收 socket、`agentSocket()` 跳过非 OPEN 的
  残留 socket，避免 attach 消失进死连接。
- 浏览器：Agent 掉线时其终端标签显示「· 重连中…」+ Dock 状态行
  「连接中断，N 个终端会话保留中，Agent 重连后自动接回（期间输入会
  排队发送）」；断线期间输入排队（上限 16K 字符）；`server_online`
  与 hello 后 `term_sessions` 广播都会触发 reattach（去重防双触发，
  新浏览器 socket 不误跳），回放后清状态并发送排队输入。面板自身
  WS 每 25 秒发精确 ping（auto-response）、65 秒无入站强制重连，
  标签同样保留接回。

### 验证（全部真跑）

- 空闲稳定性：本地 wrangler dev + 真实 Agent（0.1.1 musl）+ 终端
  开着（shell 先 `sleep 20` 后空闲），**180 秒**无输入不断线，
  Agent 日志无重连，结束时 online、latency_ms=1.1。
- 掐断模拟：TCP 代理 destroy Agent 连接（RST 等价）：浏览器收到
  server_offline，断线中 attach 回 `term_waiting`，Agent 1.6 秒重连，
  reattach 回放含断线前 `sleep` 完成后的标记，继续输入 echo 正常。
- headless Chrome（chrome-headless-shell）：面板开终端执行标记命令
  → 掐断并保持断线 → 标签「重连中…」+ 状态行截图
  （terminal-reconnecting-screenshot.png）→ 断线中敲排队命令 →
  恢复后自动接回、回放含原标记、排队命令执行、再敲命令正常
  （terminal-reconnect-screenshot.png）。
- 半开死连接：Agent 自测新增阶段，服务端收连接后装死（不回 Pong/
  文本），看门狗（测试调为 3 秒）触发 Agent 自行重连，日志明示
  `no inbound traffic for 3s (dead connection), reconnecting`。
- 回归：Agent 自测 ALL PASS（66 项，含协议 Ping 帧计数、看门狗）；
  服务端 e2e 60/60（新增精确 ping 自动响应、掐断后注册表保留/
  term_waiting/重连回放）；features 36/36；全链路 23/23；
  cargo test 3/3。
- 发布：musl 双架构重建（x86_64 1,705,904 字节 sha256 前 12 位
  e9a1a541b158；aarch64 1,474,888 字节 48cc800b8a0c），更新
  server/public/agent/ + .sha256，`wrangler deploy` 成功
  （Version ID 97cb0c81-7fb9-4972-9283-eed51331fe5e）；线上下载
  双架构哈希与本地一致（资产传播约 1 分钟，复验通过）；演示节点
  已换 0.1.1 在线（经代理，latency 约 112ms）。
- 用户 VPS 需重跑一键安装命令更新 Agent（面板同源二进制已是
  0.1.1，install.sh 校验 sha256 后替换并重启服务）；只更新服务端
  时旧 Agent 仍可连（ping 兼容），但没有协议 Ping 与看门狗。

## 分享卡重新设计（2026-12-21 晚）

用户截图指出分享卡底部 sparkline 与速率行/时间戳重叠、留白过大、健康分
过大、在线圆点灰色。`drawShareCard` 按 1200×630 网格重写：顶部品牌+
在线状态 pill（绿点+时间）/离线灰点、服务器名（长名省略）+国旗/地区/
IP/运营商/主机名（隐藏开关整行替换）、右上健康分盒、三条指标（百分比+
用量）、CPU 趋势独立区（标题含实际时间跨度、当前/平均/峰值、曲线填充
+末点）、底部五项指标等分带分隔线、页脚生成时间。下载 PNG 与预览同
canvas（1200×630）。验证：本地 wrangler dev+模拟 Agent 真实面板流程
（登录→分享卡→隐藏开/关→下载 PNG 尺寸校验）+ 四状态（隐藏开/关/长
名称/离线）渲染截图 share-card-screenshot.png；服务端 e2e 60/60、
features 36/36 无回归；已重新部署生产并验证面板 200、节点在线。

## 详情抽屉分组标签（2026-12-21 晚）

用户指出详情一页内容太多。抽屉重构为概览/终端/告警/设置四标签：
概览=指标格+uPlot 趋势+双列系统信息+分享/终端入口；终端=权限
开关+新建+本机会话列表（打开/关闭、运行中徽标）；告警=按 server
过滤的告警消息卡（进行中徽标、刷新、空状态）；设置=改名（PATCH
name）/分组/终端权限（与终端标签开关同步）/分享/删除危险区。
告警中心点卡直达告警标签；切换标签终端会话与图表不丢（回概览
requestAnimationFrame 重绘）；Esc/滚动锁定保持。验证：本地 dev+
模拟节点 headless 桌面四标签+移动端截图 detail-tabs-screenshot.png，
点遍新建终端/会话列表/改名/改分组/Esc/告警直达，控制台无错误；
服务端 e2e 60/60、features 36/36、全链路 23/23。

## 2026-12-21 晚：React + HeroUI 前端重构

- 原生 `server/public/{index.html,style.css,app.js}` + vendored
  xterm/uPlot/qrcode 前端重构为 `web/`：Vite + React 19 + TypeScript +
  Tailwind CSS v4 + HeroUI v3.2.9（`@heroui/react`/`@heroui/styles`，
  React Aria 复合组件 API；无 HeroUIProvider）。xterm、uPlot、qrcode
  改 npm 依赖打包，无 CDN。旧原生前端保留在 git 历史中可回滚，
  `public/` 不再混留旧文件。
- 视觉不变：浅灰底、单色层次、真毛玻璃、紧凑信息密度、无彩色渐变；
  HeroUI accent/focus/link 覆盖为近黑。按钮、输入、开关、复选框、
  弹窗、标签页、下拉使用 HeroUI；节点卡、统计卡、抽屉、终端 Dock
  保留定版玻璃样式。
- 架构：`App.tsx` 主状态与视图；`components/cards.tsx` 节点/告警卡；
  `components/charts.tsx` uPlot 命令式封装（实例复用、setData、销毁、
  resize）；`lib/terminal.ts` 多终端管理器（会话保活、重连回放、排队
  输入、fit/resize、vi 状态行、滚轮隔离）；`lib/share.ts` 1200×630
  分享卡。服务端 API 与 WebSocket/终端帧协议未改。
- 构建产物输出 `server/public/`（hashed assets，旧 hash 自动清理），
  保留 `install.sh` 与 `agent/` 二进制+sha256（构建前后哈希核对一致）。
  体积：JS 951.39 kB（gzip 292.36 kB），CSS 502.63 kB
  （gzip 51.30 kB），index.html 0.40 kB（gzip 0.32 kB）。
  `server npm run deploy` 先自动构建 web 再 wrangler deploy。
- 验证真跑：headless Chrome 本地 dev + 真实 Agent + 模拟节点全流程
  14/14（登录、总览+sparkline、详情四标签、终端 Dock 可见、多终端、
  vi 状态行、告警中心、分享卡 1200×630、设置、添加服务器、移动
  390px 无横溢、控制台无错误），截图更新 `panel-screenshot.png`。
  e2e 全跑（新鲜本地状态）：服务端 62/62、features 36/36、
  全链路 23/23。服务端 e2e 静态资源断言已适配 hashed bundles。
