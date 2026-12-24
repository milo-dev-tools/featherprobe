# 分地区测速 0.1.0

这是配合 Agent 0.13.0 开发版使用的独立插件。需要逐次确认流量，只提供手动检测和私有报告。当前仓库提供本地草稿，尚未签名上架。

如果想知道一台服务器从不同地点下载和上传的差别，先选择相同的地址族和两个待比较地点。试用时可选东京和法兰克福、双向、20 MiB，每个地点的每个方向分到 5 MiB。一次短时 HTTPS 测量包含连接开销，无法代表套餐上限、长期带宽或某一家运营商的整体表现。硬件测评中已有的 Cloudflare 测速保持独立。

## 测速点

| 分组 | 面板选项 | 服务来源 | 说明 |
| --- | --- | --- | --- |
| 自动就近 | Cloudflare | [Cloudflare Speed Test](https://github.com/cloudflare/speedtest) | 默认只勾选这一项。边缘位置随实际网络变化 |
| 全球固定地点 | 东京 | [LibreSpeed](https://librespeed.org/) · A573 | `librespeed.a573.net` |
| 全球固定地点 | 法兰克福 | LibreSpeed · Clouvider | `fra.speedtest.clouvider.net` |
| 全球固定地点 | 洛杉矶 | LibreSpeed · Clouvider | `la.speedtest.clouvider.net` |
| 国内固定地点 | 华北、华东、华南 | 节点管理员自建或获准使用的 LibreSpeed | 所属地区由管理员设置。未配置或域名不合法时返回不可用，零负载 |

全球地点按 [LibreSpeed 官方目录](https://librespeed.org/backend-servers/servers.php)选取，使用其[命令行测速](https://github.com/librespeed/speedtest-cli)支持的服务类型。程序内固定主机和路径，运行时不加载远程列表。目录只能说明列出的服务和用途。上线前还需复核当时的使用条件、实际可达性和服务方对分发范围的要求。请勿批量运行或绕过站点验证。

大陆站点按本机授权配置。比如[中科大测速站](https://test.ustc.edu.cn/)要求浏览器验证，[南京大学命令行测速说明](https://doc.nju.edu.cn/books/07cdf/page/6ea2e)指向[仅校园网访问的站点](https://doc.nju.edu.cn/books/07cdf/page/07e1c)。本插件未内置这些地址。

## 运行与读数

- 在服务器的插件页勾选地点、双向或单方向、自动或固定 IPv4 / IPv6、合计负载上限，再核对节点与用量。取消不会启动任务，已经开始传输后取消仍可能产生费用。
- 上限 10–100 MiB，默认 10 MiB。按所选地点数乘以方向数平分，每份向下取整到整 MiB。每行至少 1 MiB，因此七个地点双向至少需 14 MiB。选 50 MiB 时每行 3 MiB，合计最多分配 42 MiB。余量以及未配置、失败项目的配额都不挪给其他项目。
- 每行预算为 P MiB，样本数取 `max(ceil(P/8), min(3,P))`。样本按整 MiB 均分，余量从第一个样本起每个多分 1 MiB。单次请求最多 8 MiB，单行最多 13 个样本。同一地点共用一个解析结果，顺序执行，先下载再上传。首个失败只停止当前方向。
- 下载是数据流入所选节点，上传是由该节点发送生成的零字节流，不读取用户文件。每个方向的 Mbps 等于成功样本总字节数乘 8，除以成功请求合计秒数和 1,000,000。冷连接的握手耗时计入样本，不使用单次峰值。行耗时还包括该行的准备和失败耗时。
- 实测负载包含已读取的下载数据与已交给 HTTPS 客户端的上传数据，含未完成样本。实际接收量可能更少。DNS、HTTP、TLS、小型回执和网络重传等另计，机房计费流量可能更高。零成功样本时速率留空，避免误读为 0 Mbps。
- DNS 失败、非公网解析、超时、TLS 错误、HTTP 错误、非预期响应和传输中断分开显示。连接仅限 HTTPS 443，禁用代理和跳转。地址族内遇到非公网地址时拒绝连接，解析结果固定到原主机，TLS 验证使用原域名。自动模式采用系统返回的首个可用地址，不保证各地点使用相同协议。
- 测速方可见节点出口 IP，解析服务可见域名。插件不发送账号、Cookie、用户文件或额外遥测。报告仅含地点代号、方向、协议、状态、错误类别、成功数、负载、行耗时和速率，不含实际域名、IP、路径或网页原文。

## 国内测速点接入

可复用已有的授权服务。需要自建时，参照 [LibreSpeed 容器说明](https://github.com/librespeed/speedtest/blob/master/doc_docker.md) 使用 `MODE=backend`，在测速服务器上把容器的 8080 端口仅映射至 `127.0.0.1:18080`。使用已审核的固定镜像版本，在独立域名上配置可信 TLS 证书。使用[示例 Nginx 配置](deploy/nginx.conf.example)时，请替换域名、证书路径和允许的节点出口地址，只允许获准的来源访问。不要接入 CDN 或缓存。

两个固定接口的行为应与 LibreSpeed 一致。

| 端点 | 要求 |
| --- | --- |
| [GET /backend/garbage.php](https://github.com/librespeed/speedtest/blob/master/backend/garbage.php) | 查询参数 `ckSize` 为 1–8 的整数，HTTP 200，返回恰好对应 MiB 的未压缩数据 |
| [POST /backend/empty.php](https://github.com/librespeed/speedtest/blob/master/backend/empty.php) | 接收最多 8 MiB，HTTP 200，正文长度必须为零。HTML 错误页不计成功 |

在**执行测速的节点**上，为 Agent 服务设置下列可选环境变量。示例只表示位置，须替换成管理员拥有或获准使用的域名。仅填写已配置的项目。

```ini
[Service]
Environment=FEATHERPROBE_SPEED_CN_NORTH=north.example.org
Environment=FEATHERPROBE_SPEED_CN_EAST=east.example.org
Environment=FEATHERPROBE_SPEED_CN_SOUTH=south.example.org
```

使用本项目 systemd 安装器时，可将上述段落放入 `/etc/systemd/system/featherprobe-agent.service.d/regionspeed.conf`，在维护窗口重载 systemd 配置并重启 Agent。重启会短暂断开 Agent 和面板终端。只接受小写 ASCII 域名，不含协议、端口、路径、IP 字面量或登录凭据。Agent 清空子进程环境，仅为本插件传递选中的合规域名。面板不能传入或读取这些域名。更改配置后，请重新核实各地区名称与实际部署位置。

## 资源与校验

- [v1.1 描述草稿](plugin.draft.json)只声明 `network.bulk`。使用高消耗操作的 60 秒一次性确认，绑定登录会话、连接、插件版本及摘要、节点、所选参数和字节总额。Agent 再次核对声明和预算。禁止定时、自动重试、复用缓存和公开分享。
- 进程单线程，32 MiB 地址空间，80 秒软期限，Agent 90 秒硬超时。单节点两次启动间隔至少 600 秒，与硬件测评的冷却分开。普通权限降权运行，禁止 ICMP 和额外线程。沙箱限制套接字类型，目标校验由受审程序实现。
- 从仓库根目录运行以下命令可复现离线检查。[预览](http://127.0.0.1:8810/)采用模拟报告和临时签名，不连接实际节点。浏览器测试需要本机 Chrome 和 Playwright，Python 校验器依赖见[要求](../../docs/plugin-v1.1/requirements.txt)。

```sh
cargo test --offline --locked --manifest-path plugins/regionspeed/Cargo.toml
python3 docs/plugin-v1.1/check.py --draft plugins/regionspeed/plugin.draft.json --report plugins/regionspeed/report.example.json
npm --prefix server run test:regionspeed
npm --prefix server run preview:regionspeed
```

独立命令行的 `--list`、`--version`、`--help` 不访问网络。`--json` 直接执行并产生流量，面板的逐次确认和节点冷却由 Hub 与 Agent 实施。详见[参数解析](src/main.rs)、[测量方法](src/measure.rs)、[HTTPS 客户端](src/https.rs)、[Agent 策略](../../agent/src/plugins/regionspeed.rs)、[服务端校验](../../server/src/regionspeed.js)。
