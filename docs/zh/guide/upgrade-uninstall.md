# 升级、迁移与卸载

## 版本号与兼容性

Deapth 遵循 `1.x.y`：大改动升 minor（`1.x.0`），修复/小优化升 patch（`1.x.y`）。桌面端会把自身版本作为 `DEAPTH_APP_VERSION` 注入网关并校验：

- 桌面端更新后，旧版本运行中的网关会被自动停止并替换为新版本；
- 独立更新的较新网关若协议兼容，桌面端会复用；runtime 与桌面版本不匹配且需要启动网关时会明确报错；
- 升级前建议备份 `~/.deapth`（配置、技能、记忆、会话）。

## 通过安装脚本 / CLI 更新

```bash
# 在任意终端重新执行一键安装脚本（会更新源码并重建）
curl -fsSL https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.sh | sh -s -- --include-desktop --cn

# 或在仓库内使用 CLI
deapth update            # git pull + pnpm install/build + config migrate
deapth update --cn       # 使用国内镜像
deapth update --no-desktop  # 跳过桌面端重建
deapth install --desktop  # 本地重建并安装 Deapth Desktop
```

当存在 `~/.deapth/desktop-installed.json`（由 `scripts/build-desktop.sh` / `build-desktop.ps1` 写入）时，`deapth update` 会自动重建并重新安装本地 Desktop，保证桌面端与网关版本一致；`deapth update --no-desktop` 可跳过。若已安装托管 cua-driver 且未标记跳过（`runtime/cua-driver-preference.json`），`deapth update` 还会自动刷新到固定版本；可用 `deapth computer-use install --upgrade | status | doctor | permissions status | grant` 管理。镜像源参数同样支持 `--cn` / `--global`，详见 [安装](/zh/guide/installation)。

## 桌面端 Updates 面板

Workbench → **About & Diagnostics → Updates → Check updates** 会同时检查两件事：

- 最新 GitHub Release 与桌面端版本（并给出 Release 链接）；
- 已安装源码目录（`~/.deapth/app`）落后 `origin/main` 多少个 commit（用 GitHub compare API 对比本地 `HEAD`）。

任一项有新内容时会出现 **Update now** 按钮：确认后打开终端窗口运行 `deapth update`，桌面端退出（同时停掉它启动的网关），重建完成后自动重新打开桌面端。

## 从源码更新

```bash
cd deapth
git pull
pnpm install
pnpm build
pnpm gui:build    # 如使用桌面端
```

如果只更新了 runtime（源码/构建产物）而后重启网关：

- 桌面端可在 Gateways → **Restart gateway** 手动重启；
- TUI/CLI 运行的网关可由 `deapth gateway status` 查看；关闭旧实例后再启动新网关。

## 数据目录迁移 / 备份

默认数据目录 `~/.deapth`，可用 `DEAPTH_HOME` 指向自定义目录。安装后的目录结构：

```text
~/.deapth/
├── app/                 # 源码 checkout
├── runtime/node/        # 内置 Node.js v26.12.1
├── runtime/pnpm/        # 私有 pnpm + runtime/bin/pnpm wrapper
├── runtime/cua-driver/  # 可选 cua-driver 二进制
├── runtime/manifest.json
├── bin/                 # deapth、deapth.cmd、cua-driver、deapth-desktop(.cmd)
├── config.yaml / .env / skills/ / mcp/ / plugins/ / memories/ / sessions/ / cron/ / workspace/ / profiles/ / logs/ / states/ / gateway/
└── desktop-installed.json（本地构建桌面端后）
```

迁移/备份方式：

1. 停止桌面端/网关（避免写入中复制）；
2. 复制整个 `~/.deapth`（或单个 Profile 的 `~/.deapth/profiles/<name>/`）；
3. 目标机器设置相同 `DEAPTH_HOME`（或放回默认位置）后启动；
4. Secrets 的 `.env` 权限应为 `0600`；插件/技能为普通文件，可直接复制。

Profile 目录内各自独立保存 `config.yaml、skills/、mcp/、plugins/、persona/、memories/、sessions/`；Workspace 数据在 `~/.deapth/workspace/`。

## 卸载

### 卸载桌面端

删除 Deapth Desktop 应用及其安装包即可。桌面端退出时只停止自己启动的网关子进程，不会杀死外部复用的网关。

### 卸载 CLI / TUI / 源码

运行 `deapth uninstall --purge --yes`：会删除启动器、`~/.local/bin/deapth` 全局软链、安装器写入 shell rc 的 PATH 段以及 `~/.deapth`（含数据）；不带 `--purge` 则只删启动器与软链、保留数据。

### 清理数据（谨慎）

如确认不再需要数据：

```bash
# macOS / Linux：先备份或确认
rm -rf ~/.deapth
rm -f ~/.local/bin/deapth   # POSIX 软链（Windows 从用户 PATH 移除 %USERPROFILE%\.deapth\bin）
```

注意 `~/.deapth` 中包含配置、密钥 `.env`、会话、技能、记忆、Profile、Workspace 与定时任务输出；删除后不可恢复。

## 第三方依赖与本地安装引导

| 依赖 | 用途 | 是否随安装包 | 本地安装指引 | 替代方案 |
| --- | --- | --- | --- | --- |
| Node.js v26.12.1 | CLI/TUI/网关/桌面运行时 | **是 —— 安装器自带**，位于 `~/.deapth/runtime/node` | `--use-system-node` 回退需系统 Node ≥ 24 | 一键安装器自动下载并校验 |
| pnpm 11.28.5 | 构建工具 | **是 —— 私有运行时** `~/.deapth/runtime/pnpm` + `runtime/bin/pnpm` | 仅在绕过安装器时手动装 | 一键安装器自动安装 |
| `cua-driver` | Computer Use / 桌面控制 | **安装器默认尽力安装**到 `~/.deapth/runtime/cua-driver` + `~/.deapth/bin/cua-driver` | `--skip-computer-use` 跳过；可重跑 `scripts/install-cua-driver.sh`/`.ps1`；网络受限设 `DEAPTH_GITHUB_MIRROR` / `DEAPTH_CUA_DRIVER_URL` | 不使用 computer_use 工具集，或使用浏览器工具 |
| `whisper` CLI | 本地语音转文字 | 否 | `pip install openai-whisper` / conda | Voice 选择 OpenAI/Groq/SiliconFlow/DashScope STT |
| `say` | macOS 本地 TTS | macOS 系统自带 | 无需安装 | 云 TTS |
| `espeak` / `espeak-ng` | Linux 本地 TTS | 否 | `apt install espeak-ng` 等系统包 | 云 TTS |
| `bun` / `uv` | 部分技能/插件脚本运行环境 | 否 | 按各自官方文档安装 | 选择不依赖这些运行时的技能/插件 |
| Chrome/Chromium | 浏览器自动化 / 预览 | 否 | 安装对应平台 Chrome/Chromium | 使用 web_search/web_fetch 或不启用 browser 工具集 |

Voice / Plugins / MCP 页面会做状态检测并给出明确错误或缺失提示，不会静默失败。

## 从旧文档/旧版本迁移

- `docs/` 现在是 VitePress 文档站（`docs/todo` 为用户私人待办文件，保持原样不参与构建）；
- 旧版本 `docs/*.md` 设计文档如仍需查阅，请从 Git 历史恢复；
- 旧配置字段只要仍被 `config.yaml` 读取就保持兼容；遇到废弃字段可用 `deapth config validate` 检查并按提示迁移到新字段。
