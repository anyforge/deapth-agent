# 安装

Deapth Agent 当前以**源码仓库**方式分发（包名为 `@deapth/*`，未发布到公共 npm）。桌面端运行时会随安装包一起打包。

## 环境要求

| 组件 | 要求 |
| --- | --- |
| Node.js | ≥ 24（仓库 `engines.node`） |
| pnpm | 11.x（推荐，与仓库 `packageManager` 一致） |
| 操作系统 | macOS / Linux / Windows（桌面端优先 macOS/Linux） |
| Git | 克隆仓库与插件/技能安装 |

## 一键安装（macOS / Linux / Windows）

官方安装脚本：`scripts/install.sh`（macOS / Linux / WSL）与 `scripts/install.ps1`（Windows）。安装器是**自包含**的，不要求系统预装 Node.js 或 pnpm（POSIX 只需 git + curl/wget，Windows 只需 git）：

1. 下载私有 **Node.js v26.12.1** 到 `~/.deapth/runtime/node`（校验 SHA256；`--cn` 走 npmmirror Node 镜像）；
2. 安装私有 **pnpm 11.28.5** 到 `~/.deapth/runtime/pnpm`，wrapper 在 `~/.deapth/runtime/bin/pnpm`；
3. 克隆或更新 `https://github.com/AnyForge/deapth-agent.git` 到 `~/.deapth/app`；
4. 用内置 Node/pnpm 执行 `pnpm install` + `pnpm build`，并运行 `deapth install`；
5. 发布全局命令 `~/.deapth/bin/deapth`（POSIX 同时软链 `~/.local/bin/deapth`；Windows 为 `%USERPROFILE%\.deapth\bin\deapth.cmd`）并加入 PATH；
6. 安装可选 **cua-driver** 到 `~/.deapth/runtime/cua-driver` 与 `~/.deapth/bin/cua-driver`（`--skip-computer-use` / `-SkipComputerUse` 可跳过）；
7. 传 `--include-desktop` / `-IncludeDesktop` 时同时在本机构建并安装 Deapth Desktop（无需开发者 ID）；
8. 写入 `~/.deapth/runtime/manifest.json` 记录运行时路径/版本。

### 交互式安装向导（推荐）

在终端直接运行即可；`curl … | sh` 也可以，因为问题从 `/dev/tty` 读取。安装器会显示 ASCII Logo，并依次询问：

1. **安装位置**（`DEAPTH_HOME`，默认 `~/.deapth`）；
2. **下载镜像** —— 1) Auto（保留现有配置，Node 走 nodejs.org） 2) China（npmmirror：npm / Node / Electron / electron-builder） 3) Global（官方）；
3. **现在本地构建 Deapth Desktop？** macOS/有显示环境默认 `[Y/n]`，无桌面 Linux 默认 `[y/N]`（无需开发者 ID/签名证书）；
4. **安装可选 cua-driver（Computer Use）？** `[Y/n]`；
5. **现在配置模型提供商与 API Key？** `[Y/n]` —— 最后启动 `deapth setup`（DeepSeek / OpenAI / OpenRouter / SiliconFlow / Groq / 自定义；密钥写入 `~/.deapth/.env`，权限 `0600`）；
6. 显示 **Plan 计划摘要** 并确认 `Proceed with installation? [Y/n]`。

随后按 `[1/7] … [7/7]` 编号步骤执行，带实时 spinner、耗时统计、日志 `~/.deapth/logs/install.log`，最后输出安装摘要与下一步命令。参数：`--yes/-y`（接受默认并跳过 provider 向导）、`--non-interactive`（CI）、`--no-setup`、`--verbose`（直接流式输出构建日志）。

### macOS / Linux / WSL

```bash
# 一键安装：CLI + TUI + 本地自构建 Deapth Desktop
curl -fsSL https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.sh | sh -s -- --include-desktop

# 国内镜像（npm / Node / Electron / electron-builder 走 npmmirror）
curl -fsSL https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.sh | sh -s -- --include-desktop --cn

# 只安装 CLI/TUI 并跳过 cua-driver
curl -fsSL https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.sh | sh -s -- --no-desktop --skip-computer-use
```

已克隆了仓库？见下方 [本地安装（仓库内运行安装脚本）](#本地安装仓库内运行安装脚本)。

常用参数：`--home DIR`（DEAPTH_HOME，默认 `~/.deapth`）、`--install-dir DIR`（默认 `$DEAPTH_HOME/app`）、`--node-version 26.12.1`、`--use-system-node`（离线回退，要求系统 Node ≥ 24）、`--skip-computer-use`、`--no-path`、`--no-pull`、`--repo-url URL`。

### Windows（PowerShell）

```powershell
# 一键安装：CLI + TUI + 本地自构建 Deapth Desktop
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.ps1))) -IncludeDesktop

# 国内镜像
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.ps1))) -IncludeDesktop -Mirror cn
```

已克隆了仓库？见下方 [本地安装（仓库内运行安装脚本）](#本地安装仓库内运行安装脚本)。

PowerShell 参数：`-HomeDir DIR`、`-InstallDir DIR`、`-NodeVersion 26.12.1`、`-UseSystemNode`、`-SkipComputerUse`、`-NoPath`、`-NoPull`、`-RepoUrl URL`。

### 安装路径与目录结构

| 项 | POSIX（macOS/Linux） | Windows |
| --- | --- | --- |
| 全局命令 | `~/.deapth/bin/deapth` + 软链 `~/.local/bin/deapth` | `%USERPROFILE%\.deapth\bin\deapth.cmd` |
| 启动器执行 | `<DEAPTH_HOME>/runtime/node/bin/node <源码>/apps/deapth-cli/bin/deapth.mjs` | `<DEAPTH_HOME>\runtime\node\node.exe <源码>\apps\deapth-cli\bin\deapth.mjs` |
| cua-driver | `~/.deapth/runtime/cua-driver/cua-driver` + `~/.deapth/bin/cua-driver` | `...\runtime\cua-driver\cua-driver.exe` + `bin\cua-driver.cmd` |
| 桌面端（可选） | macOS `~/Applications/Deapth.app`；Linux `~/.local/opt/deapth-desktop/` | `%LOCALAPPDATA%\Programs\Deapth\` |

```text
~/.deapth/                          # DEAPTH_HOME
├── app/                          # Deapth git 源码（deapth update / 安装器更新）
├── runtime/
│   ├── node/                     # 内置 Node.js v26.12.1（bin/node 等 / node.exe）
│   ├── pnpm/                     # 私有 pnpm 11.28.5 包
│   ├── bin/pnpm(.cmd)            # 调用内置 Node 的 wrapper
│   ├── cua-driver/               # 可选 cua-driver 二进制
│   ├── cua-driver.json           # cua-driver 版本/路径记录
│   └── manifest.json             # node/pnpm/cua/deapth 版本 + installed_at
├── bin/
│   ├── deapth / deapth.cmd           # 全局 CLI 启动器（调用内置 Node）
│   ├── cua-driver / .cmd         # computer-use 驱动 wrapper/软链
│   └── deapth-desktop / .cmd       # 可选的本地桌面端启动器
├── desktop-installed.json        # scripts/build-desktop.* 写入
├── config.yaml                   # 配置
├── .env                          # 密钥（0600）
├── skills/  mcp/  plugins/  memories/  sessions/  cron/  workspace/  profiles/  states/  logs/  gateway/
```

全局启动器内嵌内置 Node 的绝对路径，因此即使系统 Node 被卸载/升级，`deapth` 仍可运行。Windows 会把 `%USERPROFILE%\.deapth\bin` 加入用户 PATH；POSIX 会在登录 shell 的 rc（zsh/bash/fish）追加带守卫的 `~/.local/bin:~/.deapth/bin` PATH 行。

### 镜像源（国内 / 海外 / 企业内网）

| 模式 | 行为 |
| --- | --- |
| `--cn` / `-Mirror cn` | npm `https://registry.npmmirror.com`；Node `https://npmmirror.com/mirrors/node`；Electron `https://npmmirror.com/mirrors/electron/`；electron-builder 二进制 `https://npmmirror.com/mirrors/electron-builder-binaries/` |
| `--global` / `-Mirror global` | npm `https://registry.npmjs.org` + Node `https://nodejs.org/dist` |
| `auto`（默认） | 保留已有 npm/Electron 设置；Node 走 `nodejs.org` |

可用环境变量单独覆盖：`DEAPTH_NPM_REGISTRY`、`DEAPTH_NODE_MIRROR`、`DEAPTH_NODE_VERSION`、`DEAPTH_PNPM_VERSION`、`ELECTRON_MIRROR`、`ELECTRON_BUILDER_BINARIES_MIRROR`、`DEAPTH_REPO_URL`（Git 镜像/代理）、`DEAPTH_GITHUB_MIRROR`（GitHub releases 前缀代理）、`DEAPTH_CUA_DRIVER_URL`（cua-driver 直链）。

### cua-driver（Computer Use）

安装器默认尽力安装 cua-driver：按系统/CPU 下载固定版本到 `~/.deapth/runtime/cua-driver`，并暴露 `~/.deapth/bin/cua-driver`。macOS 会安装带签名的 `CuaDriver.app` 并注册 LaunchServices，使 TCC 权限归属于 `com.trycua.driver`。不想安装可传 `--skip-computer-use` / `-SkipComputerUse`（写入 `runtime/cua-driver-preference.json` 记住选择，`deapth update` 不会自动刷新已跳过的安装）。

引导式管理命令（与 Hermes 一致）：

```bash
deapth computer-use install [--upgrade] [--cn] [--url URL]   # 安装/修复固定版本 cua-driver
deapth computer-use status [--json]                          # 路径/版本/就绪状态与引导
deapth computer-use doctor [--json]                          # cua-driver 健康检查矩阵
deapth computer-use permissions status [--json]              # macOS 辅助功能 + 屏幕录制
deapth computer-use permissions grant                        # macOS LaunchServices 授权
deapth computer-use skip                                     # 记住跳过偏好
```

`deapth update` 会自动刷新已安装的 cua-driver（除非已标记跳过；macOS/Linux 直接刷新，Windows 因 UAC 延后并给出指引）；在工具配置里启用 `computer_use` 且 cua-driver 缺失时会后台触发安装；桌面端 **Agents & Tools** 增加了 Computer Use 卡片，支持状态显示、Install/Repair 与 macOS **Grant permissions** 按钮。

**Windows 自启动（UIAccess / `cua-driver-serve` 登录任务）** —— 与 Hermes 一致：
- `computer_use.autostart` 默认 **false**（按需启动：每个会话按需拉驱动；安装/启用不注册计划任务，任务缺失也不算需要修复）；
- 仅在需要时（例如 SSH / Session 0 驱动 Windows）设为 `true` 并在提权环境执行 `deapth computer-use autostart enable`；注册通过 `Start-Process -Verb RunAs -Wait -PassThru` + 结构化 `-FilePath/-ArgumentList` 调用 `cua-driver autostart enable`（兼容带空格路径），随后查询 `schtasks /Query /TN cua-driver-serve /XML` 校验任务指向**当前**二进制（升级后版本路径变化会过期）；
- 命令：`deapth computer-use autostart status | sync | enable | disable`；安装/更新 hook 调用 `autostart sync` 并遵守 opt-in；
- Windows 上 `deapth update` 会延后 cua-driver 刷新并提示在交互终端执行 `deapth computer-use install --upgrade`（重新注册需要 UAC）；
- cua-driver 可能启动 UIAccess worker（`cua-driver-uia.exe`），首次运行 Windows/SmartScreen 可能提示。

手动重试：

```bash
sh scripts/install-cua-driver.sh [--version 0.52.0] [--url URL] [--force]
powershell -ExecutionPolicy Bypass -File .\scripts\install-cua-driver.ps1 [-Version 0.52.0] [-Url URL] [-Force]
```

网络受限时可设置 `DEAPTH_GITHUB_MIRROR` 为 GitHub 代理前缀，或把 `DEAPTH_CUA_DRIVER_URL` 指向可达的 release 资源。使用 `computer_use` 前需授予系统权限（macOS 辅助功能/屏幕录制；Windows UIAccess 视情况）。

## 本地自构建 Deapth Desktop

```bash
# macOS / Linux
sh scripts/build-desktop.sh            # 本地解包安装（未签名，无需 Developer ID）
sh scripts/build-desktop.sh --cn       # 使用国内镜像
sh scripts/build-desktop.sh --package  # 构建 dmg/zip（macOS）或 AppImage（Linux）
```

```powershell
# Windows PowerShell
powershell -ExecutionPolicy Bypass -File .\scripts\build-desktop.ps1
powershell -ExecutionPolicy Bypass -File .\scripts\build-desktop.ps1 -Mirror cn
powershell -ExecutionPolicy Bypass -File .\scripts\build-desktop.ps1 -Package   # NSIS 安装包
```

也可以通过 CLI：

```bash
deapth install --desktop --cn   # 初始化运行时 + 本地构建桌面端
deapth update                   # 更新源码并检测 desktop-installed.json，自动重建桌面端
deapth update --no-desktop      # 跳过桌面端重建
```

| 系统 | 本地安装位置 | 启动器 |
| --- | --- | --- |
| macOS | `~/Applications/Deapth.app`（adhoc 签名并清除隔离属性） | `~/.deapth/bin/deapth-desktop` |
| Linux | `~/.local/opt/deapth-desktop/` + `.desktop` 入口 | `~/.local/bin/deapth-desktop` |
| Windows | `%LOCALAPPDATA%\Programs\Deapth\` + 开始菜单快捷方式 | `~/.deapth/bin/deapth-desktop.cmd` |

> 本机构建的桌面端不需要 Apple Developer ID 或 Windows 代码签名证书；macOS 本地构建会做 adhoc 签名以稳定 TCC 权限。`--package` / `-Package` 生成的是未签名安装包，公开分发前仍需 macOS Developer ID + 公证，或 Windows Authenticode 证书。第三方依赖安装指引见 [升级、迁移与卸载](/zh/guide/upgrade-uninstall)。

## 本地安装（仓库内运行安装脚本）

已经 clone（或拷贝）了仓库？在仓库目录内运行安装脚本即可 —— 它会直接把当前目录当作源码（不会再 clone），同样准备好内置运行时、全局命令和可选的桌面端：

```bash
cd deapth-agent                      # 你的 checkout

# macOS / Linux
sh scripts/install.sh --include-desktop
sh scripts/install.sh --include-desktop --cn
```

```powershell
# Windows（PowerShell）
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -IncludeDesktop
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -IncludeDesktop -Mirror cn
```

安装器会把内置 Node.js + pnpm 下载到 `~/.deapth/runtime`，在 checkout 内执行 `pnpm install` + `pnpm build`，运行 `deapth install` 发布 `~/.deapth/bin/deapth`（软链 `~/.local/bin/deapth`），安装可选的 cua-driver；带 `--include-desktop` 时还会本地构建并安装 Deapth Desktop。之后的 `deapth update` 会在同一个 checkout 里 `git pull` + 重建。

> 不想自己 clone？上面的[一键安装](#一键安装macos--linux--windows)会自动克隆到 `~/.deapth/app`。

## 源码自构建（开发）

环境要求：**Node.js ≥ 24**、**pnpm 11**、Git。不跑安装器，也不会往 `~/.deapth/runtime` 装东西 —— 直接从 checkout 运行。

```bash
git clone https://github.com/AnyForge/deapth-agent.git
cd deapth-agent
pnpm install
pnpm build
```

构建成功后，主要命令入口：

```bash
# CLI
node apps/deapth-cli/bin/deapth.mjs --help
# TUI（也可通过 deapth 默认进入交互）
node apps/deapth-tui/bin/deapth-tui.mjs
# 桌面端（构建 + 启动 Electron）
pnpm gui:dev
```

可选别名：

```bash
alias deapth="node /path/to/deapth-agent/apps/deapth-cli/bin/deapth.mjs"
```

## 桌面端（Deapth Desktop）

已安装的桌面端：

```bash
deapth gui                      # 打开已安装的 Deapth Desktop（安装时带 --include-desktop）
deapth install --desktop --cn   # 如尚未安装：本地构建并安装
```

从源码运行（开发）：

```bash
pnpm install
pnpm build
pnpm gui:dev      # 等价于构建 deapth-gui 后执行 electron .
pnpm gui:build    # 仅构建桌面端
```

打包与分发脚本位于 `apps/deapth-gui/scripts/` 与 `scripts/build-desktop.sh` / `build-desktop.ps1`。桌面端会自动启动并管理本地网关进程（见 [桌面端与网关](/zh/guide/gateway)）。

## 首次配置

首次运行前建议配置至少一个模型提供商与 API Key：

```bash
deapth config show
deapth model --list
```

或在桌面端 **Workbench → Models & Providers** 中添加提供商、填写 Base URL / 模型 / Key env var，并在 **Secrets & Env** 中添加对应密钥。

最小配置示例（`~/.deapth/config.yaml`）：

```yaml
model:
  provider: deepseek
  model: deepseek-chat
  base_url: https://api.deepseek.com/v1
  key_env: DEEPSEEK_API_KEY
```

并在 `~/.deapth/.env` 中写入：

```bash
DEEPSEEK_API_KEY=sk-...
```

> `~/.deapth/.env` 文件权限为 `0600`，密钥值不会在读取配置时返回给客户端。

## 可选本地依赖

| 依赖 | 用途 | 是否必需 |
| --- | --- | --- |
| `whisper` CLI | 本地语音转文字（STT） | 可选；可在 Voice 设置改用 OpenAI 兼容 STT |
| `say`（macOS）/ `espeak` | 本地文字转语音（TTS） | 可选；macOS 系统自带 `say` |
| `cua-driver` | Computer Use / 桌面控制 | 可选 |
| `bun` / `uv` | 部分插件或 skill 脚本依赖 | 视使用情况 |

## 升级、迁移与卸载

更新、备份迁移、卸载以及第三方依赖（whisper / say / espeak / cua-driver / Chrome 等）的本地安装指引见 [升级、迁移与卸载](/zh/guide/upgrade-uninstall)。

## 数据目录

默认数据目录 `~/.deapth`（可由 `DEAPTH_HOME` 覆盖）：

```
~/.deapth/
├── app/                    # 源码 checkout（安装器 / deapth update 更新）
├── runtime/node/           # 内置 Node.js
├── runtime/pnpm/           # 私有 pnpm + runtime/bin/pnpm wrapper
├── runtime/cua-driver/     # 可选 cua-driver
├── runtime/manifest.json
├── bin/                    # deapth、deapth.cmd、cua-driver、deapth-desktop(.cmd)
├── config.yaml             # 主配置
├── .env                    # Secrets（0600）
├── memories/               # memory / user / transient
├── skills/                 # 已安装技能（支持分类子目录）
├── mcp/servers.json        # MCP 服务器
├── plugins/                # 网关插件 + ui/ UI 插件
├── cron/                   # 定时任务与执行记录
├── sessions/               # 会话与事件日志
├── profiles/               # 多 Profile 数据
├── workspace/              # 工作区目录与产物
├── states/                 # 运行状态、缓存、轨迹
├── gateway/runtime.json    # 运行中网关的 PID/URL/版本
└── logs/                   # 日志
```
