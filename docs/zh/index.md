---
layout: home
title: Deapth Agent
titleTemplate: 本地优先的自进化 AI 智能体

hero:
  name: Deapth Agent · 深渊
  text: 本地优先的自进化 AI 智能体
  tagline: 有多少人工，就有多少智能 —— 面向真实工作流的开源 Agent 内核。一个网关，CLI / TUI / Desktop 三种界面；模型、技能、MCP、插件、记忆、定时任务全部可配置、可扩展、可审计。
  image:
    src: /logo.svg
    alt: Deapth Agent
  actions:
    - theme: brand
      text: 快速开始
      link: /zh/guide/quickstart
    - theme: alt
      text: 产品介绍
      link: /zh/guide/introduction
    - theme: alt
      text: 桌面端指南
      link: /zh/gui/
    - theme: alt
      text: GitHub
      link: https://github.com/AnyForge/deapth-agent

features:
  - icon: 🎙️
    title: 语音与多模态
    details: 本地 whisper/say/espeak 或 OpenAI/Groq/SiliconFlow/DashScope 语音端点；图片/视频分析、TTS 工具、输入框语音录制与转写。
  - icon: 🌌
    title: 桌面体验与视觉定制
    details: 4 套主题与强调色、字号/密度、毛玻璃效果、聊天背景图与透明度、可拖动缩放的 Workbench、Trace 轨迹与预览面板。
  - icon: 🔄
    title: 可靠的桌面端-网关生命周期
    details: 单 Profile 单网关、真实握手探测、旧/失联网关自动接管、版本握手、崩溃自动拉起、远程网关探测与手动重启。
  - icon: 🧠
    title: 一套内核，三种界面
    details: CLI 适合脚本和自动化，TUI 适合终端交互，Deapth Desktop 提供原生桌面体验；三者共享同一网关、会话、配置、技能与记忆。
  - icon: 🔌
    title: 模型与提供商自由切换
    details: 支持任意 OpenAI 兼容端点，多提供商/多模型配置，自动检测视觉、上下文窗口与最大输出能力，支持推理强度 off 到 max。
  - icon: 🛠️
    title: 技能 · MCP · 插件
    details: 技能支持分类目录、ZIP 批量上传与在线市场检索安装；MCP 支持 stdio/HTTP/OAuth 与 JSON 粘贴导入；插件系统可扩展工具、模型提供商、Web provider 等能力。
  - icon: 🧩
    title: 可长期协作的上下文
    details: 分层记忆（memory / user / transient）、上下文压缩、工作区与 Profile 隔离、子代理委派、Done 摘要与完整轨迹。
  - icon: ⏰
    title: 自动化与定时任务
    details: Cron 支持 cron 表达式与自然语言调度、技能/工具集/模型固定、catch-up、执行审计与输出查看。
  - icon: 🛡️
    title: 安全与可控
    details: 审批门（manual / smart / off）、Secrets 写后不回显、密钥统一管理、工作区/项目隔离、细粒度工具开关与审计日志。
---

<div class="slogan-banner">
  <div class="slogan-main">有多少人工，就有多少智能</div>
  <div class="slogan-sub">The more human craft you put in, the more intelligence you get.</div>
</div>

## 演示

<p>
  <img src="/demo/tui.gif" alt="Deapth TUI 演示" width="49%" />
  <img src="/demo/gui.gif" alt="Deapth Desktop 演示" width="49%" />
</p>

用本地 stub 模型 mock 录制，无真实模型调用。左：TUI；右：Deapth Desktop。

## 设计哲学：有多少人工，就有多少智能

我们不相信“一键拥有超级智能”。一个可靠的智能体来自你明确投入的每一份**人工**：模型与凭证如何配置、规则如何写、技能如何沉淀、工具与 MCP 如何接入、记忆如何分层、审批边界如何设定、定时任务如何编排。Deapth 把这些“人工”变成可复用、可审计、可演进的工程资产——你投入得越清晰，智能体回报得越稳定。

这正是 Deapth 的宣传语：**有多少人工，就有多少智能。**

## 为什么选择 Deapth Agent？

Deapth Agent（深渊）是一个**本地优先、自进化**的智能体运行时：所有配置、会话、技能、记忆和运行数据都保存在你的机器上（默认 `~/.deapth`）。它不是一个只有聊天框的套壳，而是一套完整的智能体工程底座：

- **网关协议统一**：`deapth-gateway-v1` JSON-RPC over WebSocket / stdio，桌面端、TUI、CLI 以及远程客户端都可以连接同一个网关；
- **Provider 与模型能力持久化**：检测出的视觉能力、上下文长度、最大输出会写入配置并真实用于视觉工具、上下文压缩与预算控制；
- **可扩展**：技能目录即 Markdown，MCP 遵循标准协议，插件是标准 Node ESM 模块；
- **可运维**：运行状态、Trace、诊断、doctor、日志、定时任务执行记录都内置。

从 [安装](/zh/guide/installation) 开始，或直接跑到 [快速开始](/zh/guide/quickstart)。

## 文档导航

| 想做什么 | 从这里开始 |
| --- | --- |
| 安装并跑起来 | [安装](/zh/guide/installation) · [快速开始](/zh/guide/quickstart) |
| 配置模型与密钥 | [模型与提供商](/zh/guide/models) · [Secrets & Env](/zh/gui/#secrets-env) |
| 了解 CLI / TUI / GUI | [CLI](/zh/cli/) · [TUI](/zh/tui/) · [Deapth Desktop](/zh/gui/) |
| 扩展能力 | [技能](/zh/skills/) · [MCP](/zh/mcp/) · [插件](/zh/plugins/) · [插件开发](/zh/plugins/development) |
| 自动化 | [Cron 定时任务](/zh/cron/) · [实战工作流](/zh/guide/workflows) |
| 多身份与隔离 | [工作区与 Profile](/zh/guide/workspaces-profiles) · [安全与审批](/zh/guide/security) |
| 深入配置与协议 | [config.yaml 参考](/zh/reference/config) · [工具与工具集](/zh/reference/tools) · [Gateway RPC](/zh/reference/rpc) |
| 参与开发 | [架构与开发](/zh/development/) · [FAQ](/zh/faq) |

## 核心能力一览

| 领域 | 能力 |
| --- | --- |
| 模型 | OpenAI 兼容、多提供商、多模型、自动能力检测、推理强度、视觉/视频分析、TTS/STT |
| 交互 | CLI 单次/交互、TUI（Ink）、Electron 桌面端、JSON-RPC 网关、远程网关 |
| 扩展 | Skills（本地/ZIP/在线市场）、MCP（stdio/HTTP/OAuth）、Plugins（网关/UI 插件） |
| 自动化 | Cron 定时任务、子代理 Delegation、后台任务、自改进 Self-improve |
| 上下文 | 分层记忆、对话压缩、工作区/Profile、会话导出与恢复、Trace 轨迹 |
| 安全 | 审批模式、Secrets & Env 管理、工具开关、权限提示、审计与脱敏 |
