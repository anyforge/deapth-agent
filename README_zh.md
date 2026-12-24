<p align="center">
  <img src="assets/logo.svg" alt="Deapth" width="96" />
</p>

<h1 align="center">Deapth · 深渊</h1>

<p align="center"><b>有多少人工，就有多少智能</b></p>

<p align="center">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" /></a>
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A524-brightgreen.svg" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178c6.svg" />
  <a href="https://anyforge.github.io/deapth-agent/"><img alt="Docs" src="https://img.shields.io/badge/docs-VitePress-8b7cf6.svg" /></a>
</p>

Deapth（深渊）是一个基于 TypeScript 与 cordis 内核构建的 **本地优先 AI 智能体运行时**。一个网关驱动三种界面 —— **CLI、TUI、Deapth Desktop（Electron + React）**，共享同一套会话、配置、技能、记忆与插件。

> **宣传语：有多少人工，就有多少智能。**  
> 智能不是凭空产生的：你为智能体写下的每一份模型配置、技能、工具、规则、记忆和工作流，都会转化成它真实可用的能力。

> English README: [README.md](README.md)

## 核心亮点

| 领域 | 能力 |
| --- | --- |
| **模型与提供商** | 任意 OpenAI 兼容端点、多提供商/多模型、`/models` 自动检测、视觉/上下文/最大输出能力持久化、推理强度 `off…max`、图片/视频分析、TTS/STT |
| **三种界面** | `deapth` CLI、Ink TUI、Deapth Desktop GUI（Workbench 设置中心、Trace、预览、语音、主题、毛玻璃） |
| **技能 Skills** | `SKILL.md` 目录 + 分类 + 脚本/参考文件，ZIP 批量上传（单技能/平铺多技能/分类目录）、在线市场检索、自定义源、原子判重 |
| **MCP** | 标准 MCP（stdio / HTTP / SSE）、OAuth/Header/Key 鉴权、粘贴 JSON 新建、超时/重试、测试/启停/删除卡片 |
| **插件 Plugins** | Gateway/UI 插件、ZIP 上传、在线检索安装、插件开发 API（工具、Web provider、模型适配器、审批策略等） |
| **记忆 Memory** | `memory` / `user` / `transient` 三层、搜索、卡片编辑、TTL/归档、分层注入 |
| **自动化** | Cron 完整表单、执行记录与结果弹窗复制、catch-up；子代理委派；后台任务；自我改进 |
| **上下文** | 工作区/Profile（独立技能/MCP/插件/persona）、上下文压缩、Done 摘要、Trace、会话持久化 |
| **安全** | 审批模式（manual/smart/off）、Secrets & Env 集中管理（写后不回显）、工具开关、路径沙箱、审计日志 |
| **桌面端与网关** | 同 Profile 单网关；启动真实握手探测；旧/失联网关自动接管；版本握手；崩溃自动拉起；远程网关探测；手动重启 |

## 一键安装（macOS / Linux / Windows）

```bash
# macOS / Linux / WSL —— 安装 CLI + TUI 并在本地自构建 Deapth Desktop（无需 Apple Developer ID）
curl -fsSL https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.sh | sh -s -- --include-desktop

# 国内镜像（npmmirror：npm / Electron / electron-builder 二进制）
curl -fsSL https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.sh | sh -s -- --include-desktop --cn
```

```powershell
# Windows PowerShell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.ps1))) -IncludeDesktop

# 国内镜像
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.ps1))) -IncludeDesktop -Mirror cn
```

一键安装只需要 **git** + `curl`/`wget`（Node.js 与 pnpm 由安装器自带）；源码构建需要 **Node.js ≥ 24**、**pnpm 11**、Git。

### 本地自构建 Deapth Desktop

```bash
# macOS / Linux
sh scripts/build-desktop.sh [--cn] [--package]
# Windows
powershell -ExecutionPolicy Bypass -File .\scripts\build-desktop.ps1 [-Mirror cn] [-Package]
# 或通过 CLI
deapth install --desktop --cn
deapth update            # 如果已安装桌面端（~/.deapth/desktop-installed.json），自动重建
```

本地安装位置：macOS `~/Applications/Deapth.app`（+ `~/.deapth/bin/deapth-desktop`），Linux `~/.local/opt/deapth-desktop/`（+ `~/.local/bin/deapth-desktop`），Windows `%LOCALAPPDATA%\Programs\Deapth\`（+ 开始菜单快捷方式与 `~/.deapth/bin/deapth-desktop.cmd`）。

### 镜像源

- `--cn` / `-Mirror cn`：npm `https://registry.npmmirror.com`、Electron `https://npmmirror.com/mirrors/electron/`、electron-builder 二进制 `https://npmmirror.com/mirrors/electron-builder-binaries/`；
- `--global`：强制官方 npm registry；默认 `auto` 保留已有 npm/Electron 配置；
- 可用环境变量单独覆盖：`DEAPTH_NPM_REGISTRY`、`ELECTRON_MIRROR`、`ELECTRON_BUILDER_BINARIES_MIRROR`、`DEAPTH_REPO_URL` / `--repo-url`（Git 镜像/代理）；Node 24+ 下载镜像示例：`https://npmmirror.com/mirrors/node/`。

完整说明见 [安装指南](docs/zh/guide/installation.md)。

## 安装

一键安装环境要求：**git** + `curl`/`wget`（内置 Node/pnpm）；源码构建要求：**Node.js ≥ 24**、**pnpm 11**、Git。

```bash
git clone https://github.com/AnyForge/deapth-agent.git
cd deapth
pnpm install
pnpm build

# CLI
node apps/deapth-cli/bin/deapth.mjs --help

# TUI
node apps/deapth-tui/bin/deapth-tui.mjs

# 桌面端（构建并启动 Electron）
pnpm gui:dev
```

可选别名：

```bash
alias deapth="node /path/to/deapth/apps/deapth-cli/bin/deapth.mjs"
```

## 快速开始

在 `~/.deapth/config.yaml` 写入最小配置：

```yaml
model:
  provider: deepseek
  model: deepseek-chat
  base_url: https://api.deepseek.com/v1
  key_env: DEEPSEEK_API_KEY
```

在 `~/.deapth/.env` 写入密钥（权限 0600，界面按需读取/写后不回显）：

```bash
DEEPSEEK_API_KEY=sk-...
```

```bash
deapth run "总结这个仓库"
deapth                              # 进入交互式 TUI
pnpm gui:dev                      # 启动 Deapth Desktop
```

也可以在桌面端 **Settings → Models & Providers / Secrets & Env** 图形化配置。

## Desktop Workbench

右上角齿轮打开可拖动、可缩放的 Workbench：

- **Appearance**：主题、强调色、密度、毛玻璃效果、聊天背景图透明度；
- **Models & Providers**：提供商增删改、参数编辑、连接测试、模型自动检测、能力持久化；
- **Secrets & Env**：集中管理 `.env`/环境变量，支持 Edit / Delete；
- **Agents & Tools**：运行时限制/重试/超时、Delegation 配置、审批与工具开关；
- **Voice**：本地语音 CLI 或 OpenAI/Groq/SiliconFlow/DashScope 预设、状态检查、Test TTS；
- **Skills**：ZIP 上传、内置/自定义市场源、分组检索、按分类安装、卡片展示；
- **MCP Servers**：超时/重试配置、JSON 粘贴导入、卡片 Test/Enable/Delete；
- **Plugins**：配置、ZIP 上传、在线检索、已安装卡片与 UI 插件预览；
- **Memory / Cron / Workspaces / Profiles / Gateways / About**：完整管理界面。

## 仓库结构

```
vendor/                 cordis 内核与运行时依赖
packages/               核心服务：
  boot/app-boot           配置加载与服务装配
  core/agent-loop         Agent 循环、压缩、子代理
  core/memory             分层记忆与本体
  core/skills             技能目录与市场源
  core/approval           审批门与 guardian
  core/tools              工具注册、并行、超时
  core/cron               定时调度与执行审计
  gateway/gateway         网关 RPC 与会话流式事件
  llm/...                 模型适配器
  tools/builtin-tools     文件/Shell/Web/媒体/技能/记忆工具
apps/
  deapth-cli                命令行
  deapth-tui                Ink TUI
  deapth-gui                Electron + React 桌面端
docs/                     VitePress 文档站（中英双语，GitHub Pages）
scripts/                  安装器、本地桌面构建、logo 生成、网关启动入口
testings/                 冒烟测试、审计、基准与测试辅助脚本
```

## 文档

完整中英双语文档位于 [`docs/`](docs/)（VitePress）；默认英文主站为 `docs/`，中文文档位于 `docs/zh/`：

```bash
cd docs && npm install && npm run dev
```

推送 `docs/**` 到 `main` 分支后，`.github/workflows/docs.yml` 会自动构建并部署到 GitHub Pages。文档覆盖产品介绍、安装配置、模型与提供商、工作区/Profile、桌面端与网关、安全审批、CLI/TUI/GUI、技能、MCP、插件（含开发教程）、Cron、记忆、配置/RPC 参考、架构开发与 FAQ。

## 安全

- 审批门 `manual` / `smart` / `off`，审批超时、无人值守 cron 策略、连续拒绝熔断；
- Secrets 存于 Profile `.env`（0600），列表不回显值，只有显式 Edit 才读取当前值；
- `skills.write_approval` 让 `skill_manage` 写操作走审批门；ZIP 上传校验路径穿越/大小/重名；
- 桌面端接管网关前校验进程身份，不误杀其他进程；
- 日志/诊断脱敏，审批与工具调用可审计。

## 许可证

Deapth 采用 **Apache License 2.0** 开源，详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。

第三方组件保留各自许可证（例如 `vendor/` 下 cordis 运行时组件为 MIT License）。

## 参考应用

Deapth 的产品结构与工程实践参考了成熟开源智能体项目的经验，尤其是：

- **Hermes Agent** —— https://github.com/NousResearch/hermes-agent
- **DeepSeek Harness（DSH）** —— https://github.com/deepseek-ai/deepseek-harness

Deapth 是独立实现，与 Hermes、DeepSeek Harness 项目无隶属或背书关系；其许可证与声明归各自项目所有。## 一键安装（macOS / Linux / Windows）

安装器是**自包含**的：会把**内置 Node.js v26.12.1** 与私有 **pnpm 11.28.5** 下载到 `~/.deapth/runtime/`，克隆/更新源码到 `~/.deapth/app` 并构建，发布全局 `deapth` 命令，并安装可选的 `cua-driver`（Computer Use）。**不要求系统预装 Node.js**（只需要 `git` 与 `curl`/`wget`）。

```bash
# macOS / Linux / WSL —— CLI + TUI + 本地自构建 Deapth Desktop（无需 Apple Developer ID）
curl -fsSL https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.sh | sh -s -- --include-desktop

# 国内镜像（npmmirror：npm / Node / Electron / electron-builder 二进制）
curl -fsSL https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.sh | sh -s -- --include-desktop --cn
```

```powershell
# Windows PowerShell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.ps1))) -IncludeDesktop

# 国内镜像
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.ps1))) -IncludeDesktop -Mirror cn
```

在终端中是**交互式向导**：ASCII Logo → 依次询问安装位置、镜像（Auto / China / Global）、是否本地构建 Desktop `[Y/n]`、是否安装 cua-driver `[Y/n]`、是否配置模型提供商 `[Y/n]`（调用 `deapth setup`，内置 DeepSeek / OpenAI / OpenRouter / SiliconFlow / Groq / 自定义预设，API Key 写入 `.env` 权限 0600）→ 计划摘要 → 带 spinner、耗时、日志（`~/.deapth/logs/install.log`）的编号步骤 → 最终摘要与下一步命令。

常用参数：`--yes/-y` / `-Yes`（接受默认）、`--non-interactive` / `-NonInteractive`（CI）、`--no-setup` / `-NoSetup`、`--skip-computer-use` / `-SkipComputerUse`、`--no-desktop` / `-NoDesktop`、`--home DIR` / `-HomeDir DIR`、`--node-version VER`、`--verbose` / `-VerboseLog`。

### 安装路径与目录结构

全局命令：`~/.deapth/bin/deapth`（POSIX 额外软链到 `~/.local/bin/deapth`），Windows 为 `%USERPROFILE%\.deapth\bin\deapth.cmd`；安装器会加入 PATH。启动器直接调用内置 Node，因此系统没有 Node 也能运行 `deapth`。

```text
~/.deapth/                         # DEAPTH_HOME（配置、.env、skills/、mcp/、plugins/、memories/、sessions/、cron/、workspace/、logs/）
├── app/                         # Deapth 源码 checkout（deapth update / 安装器更新）
├── runtime/
│   ├── node/                    # 内置 Node.js v26.12.1（bin/node 或 node.exe）
│   ├── pnpm/                    # 私有 pnpm 11.28.5
│   ├── bin/pnpm(.cmd)           # 使用内置 Node 的 wrapper
│   ├── cua-driver/              # 可选 cua-driver（Computer Use）
│   └── manifest.json            # 记录的版本/路径
├── bin/                         # 全局命令：deapth、deapth.cmd、cua-driver、deapth-desktop(.cmd)
└── desktop-installed.json       # 本地构建 Desktop 后写入
```

### 本地自构建 Deapth Desktop

```bash
# macOS / Linux
sh scripts/build-desktop.sh [--cn] [--package]
# Windows
powershell -ExecutionPolicy Bypass -File .\scripts\build-desktop.ps1 [-Mirror cn] [-Package]
# 或通过 CLI
deapth install --desktop --cn
deapth update            # 已安装桌面端时自动重建（~/.deapth/desktop-installed.json）
```

安装位置：macOS `~/Applications/Deapth.app`（+ `~/.deapth/bin/deapth-desktop`）；Linux `~/.local/opt/deapth-desktop/`（+ `~/.local/bin/deapth-desktop`）；Windows `%LOCALAPPDATA%\Programs\Deapth\`（+ 开始菜单快捷方式与 `~/.deapth/bin/deapth-desktop.cmd`）。

### cua-driver（Computer Use）

默认安装到 `~/.deapth/runtime/cua-driver`，并软链/包装为 `~/.deapth/bin/cua-driver`（Windows `cua-driver.cmd`）；不想安装可传 `--skip-computer-use` / `-SkipComputerUse`（写入 `runtime/cua-driver-preference.json` 记住选择）。macOS 会安装带签名的 `CuaDriver.app` 并注册 LaunchServices 以稳定 TCC 身份。引导式命令：`deapth computer-use install|status|doctor|permissions status|permissions grant|skip`；桌面端 Agents & Tools 增加 Computer Use 卡片（Install/Repair 与 Grant permissions）。`deapth update` 自动刷新已安装驱动（除非跳过；Windows 因 UAC 延后并提示交互执行）；启用 `computer_use` 且缺失时后台触发安装。Windows 自启（`computer_use.autostart: true`）为 opt-in：提权调用 `cua-driver autostart enable` 注册 `cua-driver-serve` 并以 `schtasks /XML` 校验当前二进制；CLI：`deapth computer-use autostart status|sync|enable|disable`。网络受限可设 `DEAPTH_GITHUB_MIRROR` / `DEAPTH_CUA_DRIVER_URL`，或手动运行 `sh scripts/install-cua-driver.sh` / `powershell -ExecutionPolicy Bypass -File scripts\install-cua-driver.ps1`。

### 镜像源

- `--cn` / `-Mirror cn`：npm `https://registry.npmmirror.com`、Node `https://npmmirror.com/mirrors/node`、Electron `https://npmmirror.com/mirrors/electron/`、electron-builder 二进制 `https://npmmirror.com/mirrors/electron-builder-binaries/`；
- `--global`：官方 npm registry + `https://nodejs.org/dist`；默认 `auto` 保留已有 npm/Electron 配置；
- 可用环境变量覆盖：`DEAPTH_NPM_REGISTRY`、`DEAPTH_NODE_MIRROR`、`DEAPTH_NODE_VERSION`、`ELECTRON_MIRROR`、`ELECTRON_BUILDER_BINARIES_MIRROR`、`DEAPTH_REPO_URL` / `--repo-url`、`DEAPTH_CUA_DRIVER_URL`、`DEAPTH_GITHUB_MIRROR`。

完整说明见 [安装指南](docs/zh/guide/installation.md)。

## 安装

环境要求：**Node.js ≥ 24**、**pnpm 11**、Git。

```bash
git clone https://github.com/AnyForge/deapth-agent.git
cd deapth
pnpm install
pnpm build

# CLI
node apps/deapth-cli/bin/deapth.mjs --help

# TUI
node apps/deapth-tui/bin/deapth-tui.mjs

# 桌面端（构建并启动 Electron）
pnpm gui:dev
```

可选别名：

```bash
alias deapth="node /path/to/deapth/apps/deapth-cli/bin/deapth.mjs"
```

## 快速开始

在 `~/.deapth/config.yaml` 写入最小配置：

```yaml
model:
  provider: deepseek
  model: deepseek-chat
  base_url: https://api.deepseek.com/v1
  key_env: DEEPSEEK_API_KEY
```

在 `~/.deapth/.env` 写入密钥（权限 0600，界面按需读取/写后不回显）：

```bash
DEEPSEEK_API_KEY=sk-...
```

```bash
deapth run "总结这个仓库"
deapth                              # 进入交互式 TUI
pnpm gui:dev                      # 启动 Deapth Desktop
```

也可以在桌面端 **Settings → Models & Providers / Secrets & Env** 图形化配置。

## Desktop Workbench

右上角齿轮打开可拖动、可缩放的 Workbench：

- **Appearance**：主题、强调色、密度、毛玻璃效果、聊天背景图透明度；
- **Models & Providers**：提供商增删改、参数编辑、连接测试、模型自动检测、能力持久化；
- **Secrets & Env**：集中管理 `.env`/环境变量，支持 Edit / Delete；
- **Agents & Tools**：运行时限制/重试/超时、Delegation 配置、审批与工具开关；
- **Voice**：本地语音 CLI 或 OpenAI/Groq/SiliconFlow/DashScope 预设、状态检查、Test TTS；
- **Skills**：ZIP 上传、内置/自定义市场源、分组检索、按分类安装、卡片展示；
- **MCP Servers**：超时/重试配置、JSON 粘贴导入、卡片 Test/Enable/Delete；
- **Plugins**：配置、ZIP 上传、在线检索、已安装卡片与 UI 插件预览；
- **Memory / Cron / Workspaces / Profiles / Gateways / About**：完整管理界面。

## 仓库结构

```
vendor/                 cordis 内核与运行时依赖
packages/               核心服务：
  boot/app-boot           配置加载与服务装配
  core/agent-loop         Agent 循环、压缩、子代理
  core/memory             分层记忆与本体
  core/skills             技能目录与市场源
  core/approval           审批门与 guardian
  core/tools              工具注册、并行、超时
  core/cron               定时调度与执行审计
  gateway/gateway         网关 RPC 与会话流式事件
  llm/...                 模型适配器
  tools/builtin-tools     文件/Shell/Web/媒体/技能/记忆工具
apps/
  deapth-cli                命令行
  deapth-tui                Ink TUI
  deapth-gui                Electron + React 桌面端
docs/                     VitePress 文档站（中英双语，GitHub Pages）
scripts/                  安装器、本地桌面构建、logo 生成、网关启动入口
testings/                 冒烟测试、审计、基准与测试辅助脚本
```

## 文档

完整中英双语文档位于 [`docs/`](docs/)（VitePress）；默认英文主站为 `docs/`，中文文档位于 `docs/zh/`：

```bash
cd docs && npm install && npm run dev
```

推送 `docs/**` 到 `main` 分支后，`.github/workflows/docs.yml` 会自动构建并部署到 GitHub Pages。文档覆盖产品介绍、安装配置、模型与提供商、工作区/Profile、桌面端与网关、安全审批、CLI/TUI/GUI、技能、MCP、插件（含开发教程）、Cron、记忆、配置/RPC 参考、架构开发与 FAQ。

## 安全

- 审批门 `manual` / `smart` / `off`，审批超时、无人值守 cron 策略、连续拒绝熔断；
- Secrets 存于 Profile `.env`（0600），列表不回显值，只有显式 Edit 才读取当前值；
- `skills.write_approval` 让 `skill_manage` 写操作走审批门；ZIP 上传校验路径穿越/大小/重名；
- 桌面端接管网关前校验进程身份，不误杀其他进程；
- 日志/诊断脱敏，审批与工具调用可审计。

## 许可证

Deapth 采用 **Apache License 2.0** 开源，详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。

第三方组件保留各自许可证（例如 `vendor/` 下 cordis 运行时组件为 MIT License）。

## 参考应用

Deapth 的产品结构与工程实践参考了成熟开源智能体项目的经验，尤其是：

- **Hermes Agent** —— https://github.com/NousResearch/hermes-agent
- **DeepSeek Harness（DSH）** —— https://github.com/deepseek-ai/deepseek-harness

Deapth 是独立实现，与 Hermes、DeepSeek Harness 项目无隶属或背书关系；其许可证与声明归各自项目所有。
