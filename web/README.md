# NodePulse Web

React 19 + HeroUI v3 + Tailwind CSS v4 + Vite + TypeScript 面板源码。

```bash
npm install
npm run build   # 输出到 ../server/public/，保留 install.sh 与 agent/
npm run dev     # 热更新开发，/api 与 /ws 代理到 127.0.0.1:8787
node scripts/verify.mjs  # 本地 dev + 节点就绪后全流程浏览器验证
```

部署：`cd ../server && npm run deploy`（自动先构建本目录）。
