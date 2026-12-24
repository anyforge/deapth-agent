# 架构与开发

## Monorepo 结构

Deapth 使用 pnpm workspace + TypeScript（tsdown 打包）：

```
vendor/                 cordis 内核与基础依赖
packages/
  boot/app-boot         配置加载、服务装配、Kernel Wiring
  core/
    agent-loop          多轮 Agent 循环、工具执行、压缩、子代理
    memory              分层记忆、索引、本体
    skills              技能目录、市场 provider、ZIP 安全安装
    compaction          上下文压缩
    delegate            子代理委派
    approval            审批门、危险命令检测、guardian
    tools               工具注册、并行、超时、结果截断
    cron                调度、执行审计、输出
    system-prompt       系统提示组装（persona/技能/记忆/教训）
    plugins / mcp ...   插件加载与 MCP 客户端
  gateway/gateway       网关 RPC、会话、流式事件、桌面扩展 RPC
  llm/...               模型适配器
  execution/...         shell / 沙箱 / subprocess
  tools/builtin-tools   内置工具（文件/shell/web/媒体/技能/记忆/委派）
apps/
  deapth-cli              命令行
  deapth-tui              Ink 终端界面
  deapth-gui              Electron + React 桌面端
scripts/                安装器、本地桌面构建、logo 构建、网关启动入口
testings/               冒烟测试、审计、基准与测试辅助脚本
```

## 构建与测试

```bash
pnpm install
pnpm build             # 生成 logo、tsc -b、tsdown
pnpm test              # pre-GUI 验收
pnpm smoke             # smoke 套件
pnpm audit:gate        # 审计门
pnpm gui:build         # GUI 构建（tsc + vite + electron + version 校验）
pnpm gui:smoke         # GUI smoke
```

版本约定：小优化/bugfix 升 patch（1.x.y），大改动升 minor（1.x.0），major 尽量不动；改动同步到根 `CHANGELOG.md`、各处版本号与文档。

## 设计约定

- **真实接线**：设置页字段必须落到实际服务消费，不能只写配置；
- **热更新优先**：运行配置通过 `applyRuntimeConfig` 广播到 agent-loop / delegate / approval / tools / memory / cron / mcp 等；
- **能力检测持久化**：vision/context/max output 写入配置并用于实际预算/视觉/输出；
- **防御式安全**：ZIP 安全校验、路径穿越防护、进程身份校验、Secrets write-only、审批门默认安全；
- **可观察**：Trace、Done 摘要、日志、doctor、smoke 测试覆盖关键链路。

## 许可证

Deapth 采用 **Apache License 2.0** 开源：见根目录 `LICENSE` 与 `NOTICE`；第一方 `package.json` 的 license 为 `Apache-2.0`，第三方组件保留各自许可证。

## 文档贡献

本文档基于 VitePress 构建，位于 `docs/`：

```bash
cd docs
npm install
npm run dev -- --host 127.0.0.1 --port 5173
npm run build
```

推送 `docs/**` 到 `main` 分支后 GitHub Actions 自动构建并部署到 GitHub Pages。
