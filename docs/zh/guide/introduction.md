# 产品介绍

> **有多少人工，就有多少智能。** Deapth 把模型配置、技能、工具、规则、记忆与工作流这些“人工投入”沉淀为可复用、可审计的工程资产。

Deapth Agent（深渊）是一个用 TypeScript 构建的本地优先、自进化智能体。它借鉴了成熟 Agent 框架（Hermes、DeepSeek Harness、Claude Code、Codex 等）的通用产品结构，但实现、界面、协议与扩展机制是独立的一套工程。

## 设计理念

1. **一个内核，多个入口**  
   内核（Agent Loop、Tools、Memory、Skills、MCP、Cron、Gateway）独立于界面。CLI、TUI、Desktop 只是不同客户端，共享同一份网关与会话数据。
2. **本地优先，配置即真相**  
   配置保存在 `~/.deapth/config.yaml`，会话、技能、记忆、MCP、插件、日志都在 `~/.deapth` 下。没有云端托管依赖。
3. **可扩展优先**  
   技能是 Markdown 文件；MCP 是标准协议服务器；插件是独立的 Node ESM 目录；模型提供商是 OpenAI 兼容适配器。
4. **真实接线**  
   设置页与配置项都会落到实际运行逻辑：上下文压缩、视觉分析、预算、审批、超时、重试、工具并发等都会真实消费。
5. **可控与可观察**  
   审批门、Secrets 隔离、工具开关、Trace 轨迹、Done 摘要、诊断与 doctor 是产品核心部分。

## 系统架构

```
┌────────────────────┐  ┌────────────┐  ┌────────────────────┐
│  Deapth CLI / TUI    │  │  网关协议   │  │  Deapth Desktop GUI  │
│  (stdio client)    │◄─┤ WebSocket  ├─►│  (Electron + React) │
└────────────────────┘  │ JSON-RPC   │  └────────────────────┘
                        └─────┬──────┘
                              │
                 ┌────────────▼─────────────┐
                 │      Deapth Gateway        │
                 │  - Session / Agent Loop  │
                 │  - Tools / Approvals     │
                 │  - Memory / Skills       │
                 │  - MCP / Plugins / Cron   │
                 └────────────┬─────────────┘
                              │
          ┌───────────────────┼───────────────────┐
          ▼                   ▼                   ▼
   OpenAI-compatible    MCP servers (stdio/HTTP)  Local files / shell
   model endpoints                                ~/.deapth profiles
```

## 主要模块

- **Agent Loop**：多轮模型调用、工具执行、并行工具、重试与退避、自动恢复周期、子代理派发、上下文压缩。
- **Provider / Model**：任意 OpenAI 兼容端点；多提供商配置；模型能力检测（视觉、上下文、最大输出）与持久化。
- **Tools**：文件读写、Shell、搜索/抓取、浏览器/Computer Use（可选依赖）、图片/视频/音频、技能/记忆/委派/Cron。
- **Memory**：`memory` / `user` / `transient` 三层，支持检索、清理、归档与生命周期。
- **Skills**：`SKILL.md` + 子目录（references/templates/scripts/assets），支持分类、ZIP 上传与在线检索安装。
- **MCP**：标准 MCP 服务器，本地 stdio 或远程 HTTP/SSE，支持 OAuth/Header/Key 鉴权。
- **Plugins**：网关插件与 UI 插件，支持本地目录、ZIP 上传、在线检索安装。
- **Cron**：定时任务与执行记录，支持 cron 表达式、技能/工具集/模型固定、catch-up。
- **Gateway**：`deapth-gateway-v1` JSON-RPC over WebSocket/stdio；桌面端与 TUI 共用的会话与配置服务。
- **Desktop GUI**：Electron + React，Workbench 设置中心、Trace、预览、语音、主题、毛玻璃、聊天背景等。

## 适用场景

- 本地代码/文档/研究/自动化任务；
- 接入企业内网或私有模型端点；
- 需要可审计、可扩展、可定制的个人或团队智能体；
- 需要 CLI/TUI 与桌面端共享上下文的混合工作流。

继续阅读：[安装](/zh/guide/installation) · [快速开始](/zh/guide/quickstart) · [核心配置](/zh/guide/configuration)。
