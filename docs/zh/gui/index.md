# Deapth Desktop GUI

Deapth Desktop 是基于 Electron + React 的原生桌面客户端，与 CLI/TUI 共用同一网关、会话、技能、记忆与配置。它不只是聊天窗口，还提供完整的 **Workbench 设置中心**、Trace 轨迹、预览面板与视觉定制。

## 安装与启动

```bash
deapth gui        # 打开已安装的 Deapth Desktop（安装时带 --include-desktop）
deapth install --desktop --cn   # 如尚未安装桌面端：本地构建并安装

# 从源码 checkout 运行（开发）
pnpm install
pnpm build
pnpm gui:dev      # 构建 deapth-gui 并启动 Electron
pnpm gui:build    # 仅构建 GUI
```

桌面端会自动启动/复用本地网关。关于启动探测、单实例、重启与更新时桌面端与网关的行为，见 [桌面端与网关](/zh/guide/gateway)。

## 主界面

- **左侧栏**：工作区切换、会话列表（标题 + 时间 + 置顶/菜单）、新建会话、底部 Profile 切换；
- **中间聊天区**：会话标题、Trace/预览入口、消息流、来源/文件更改清单、输入框与状态行；
- **右侧检查器**：Trace 轨迹、预览 Browser 视图；
- **底部状态栏**：连接状态、本地/远程、gateway 版本、上下文、语言、快捷键、Desktop 版本。

### 聊天体验

- 流式回复：思考/工具/中间回复轮流显示，正在运行项显示转圈，最近项默认展开；
- 中间回复与插话（steer）：发送新消息不会打断当前 turn，而是注入当前 turn，不会产生 `[interrupted]` 新会话；
- Done 摘要：每轮可展开查看思考、工具列表、中间回复与耗时；
- 来源/文件更改：Markdown 竖向列表，>5 条自动折叠；可点击打开/复制；
- 粘贴：超长文本自动转存为粘贴文件供后续读取；
- 模型菜单：输入框上方模型 pill，点击可切换 provider/model 与 reasoning effort；
- 语音：输入框麦克风按钮支持录音/转写/停止，遵循 Voice 设置；
- 长对话：渲染上限、分页加载历史消息。

## Workbench 设置中心

右上角齿轮打开可拖动、可缩放的 Workbench 窗口（尺寸/位置持久化）。导航包含：

### Appearance（外观）
- 语言：English / 简体中文；
- 字体大小：界面字号、聊天字号（12–16px）；
- Accent 主题色：Amber / Cobalt / Teal / Pink / Green，以及 4 套界面主题（Graphite / Midnight / Paper / Terminal）；
- Reduce transparency / Reduce motion / Density；
- **Glass effect**：毛玻璃模糊开关 + 4–32px 强度；
- **Chat background image**：选择本地图片作为聊天背景，默认无；支持 **透明度滑块 5%–95%（默认 30%）**，浅色主题下仍保持可读，可更换/清除；
- 导入/导出主题 JSON、编辑主题 tokens。

### Models & Providers
- Provider 列表、添加/编辑/删除、Use、Test、Detect models；
- 参数：Base URL、Key env、API key（write-only）、默认模型、模型列表、temperature、top_p、max_tokens、context_length；
- 能力检测结果持久化（vision/context/max_tokens），模型切换走 `model.select`；详见 [模型与提供商](/zh/guide/models)。

### Secrets & Env
- 集中管理 `.env` 与进程环境变量（名称/来源/引用关系）；
- Add / Edit（读取当前值修改）/ Delete；值按需读取，不批量暴露；
- 模型、MCP、Voice 的 `key_env` 均可引用这里的变量。

### Agents & Tools
- **Agent & model runtime**：max_turns、max_iterations、llm.max_retries、auto_recovery_cycles、退避延迟、streaming idle timeout、api timeout、verify_on_stop；
- **Subagents (delegation)**：并发、迭代、超时、最大深度、摘要预算、oneshot 配额、自动恢复等（仅配置；实时活动在对话/Trace 中查看）；
- **Approvals & tools**：审批模式 manual/smart/off、工具与审批参数、工具列表开关与过滤。

### Voice 语音配置
- 预设：Local speech、OpenAI、Groq、SiliconFlow、DashScope；
- STT/TTS provider、model、base URL、key env、语言、voice；
- 当前状态（provider/key/local 二进制检查）；
- Test TTS 按钮；
- 本地 STT 使用 PATH 中的 `whisper` CLI；本地 TTS macOS 使用系统 `say`，Linux 使用 `espeak`；云 provider 使用 OpenAI 兼容 `/audio/transcriptions` 与 `/audio/speech`。

### Skills
- 上传技能 ZIP：单技能、多技能平铺、带分类目录（`category/skill/SKILL.md`），严格校验与原子判重；
- 在线检索：内置 skill market sources（SkillHub / ModelScope / ClawHub / QwenPaw / skills.sh），可启用/禁用、可新建自定义源（复用内置协议 + 自定义 base URL/token env）；
- 结果按源分组、可滚动卡片、可选择已有分类/新分类/未分类安装；
- 已安装技能按分类卡片展示，仅 Delete 操作。

### MCP Servers
- 超时/重试配置（discovery/connect/call/retry）；
- 粘贴 JSON 新建：支持 `mcpServers`、单对象、数组；stdio/local 与 http/remote/sse；Header/API Key/OAuth 鉴权；明文 token 自动转成 Secrets 占位符；
- 解析预览；已安装卡片显示状态/工具数/transport/auth，支持 Test、Enable/Disable、Delete。

### Plugins
- 配置 plugins.enabled/disabled 与 clone timeout；
- 上传插件 ZIP（网关插件或 `ui/<id>` UI 插件，含 manifest 与入口校验、判重）；
- 在线检索（GitHub 仓库搜索、可滚动卡片、一键安装）；
- 已安装 Gateway/UI 插件卡片、Preview（UI）、Delete。

### Memory
- 分组卡片：`memory / user / transient`，标题与卡片贴合；
- 多行新建编辑器、卡片内编辑/删除、搜索。

### Cron
- 完整任务表单（schedule 预设、prompt、deliver、repeat、skills、toolsets、context_from、workdir、timezone、wrap、script、选项）；
- 任务列表卡片：Edit / Pause / Resume / Run now / Remove；
- Recent executions 可滚动卡片，**View result** 打开模态弹窗并支持 Copy。

### Workspaces
- Reload、已有工作区（Use / Rename / Remove）、新建工作区；不再显示 Bind project directory。

### Profiles
- Reload、已有 Profile 卡片（Configure / Switch / Rename / Delete）；
- Configure：Skills / MCP servers / Plugins 分组卡片勾选启用/禁用；
- New profile：persona 四块（Identity / Soul / Rules / Tools）+ 从现有 Profile 拷贝资产。

### Gateways
- Local gateway 与远程网关卡片，均显示版本号；
- Restart gateway 按钮；
- 新建远程网关：Name/URL/Ticket 字段排列一致，Probe connection（真实握手探测）通过后才会保存。

### About & Diagnostics
- 版本信息、Check updates（内置 release feed）；
- 诊断信息复制、Run doctor、日志路径；
- 系统权限竖向列表（麦克风、屏幕录制、文件、剪贴板、辅助功能、自动化、完全磁盘访问、相机、本地网络、通知、蓝牙）。

## 预览面板

右侧预览面板用于打开网页/本地预览（Electron WebContentsView，沙箱隔离）；支持查看会话中的 URL 产物或本地预览，详见界面内 Preview 标签。

## 快捷键

- `Cmd/Ctrl+K`：命令面板；
- `Cmd/Ctrl+N`：新建会话；
- `Cmd/Ctrl+,`：打开设置；
- `Esc`：关闭弹窗/菜单链（右侧检查器 → 弹窗 → 设置 → 语音 → 斜杠面板 → 模型菜单等）。
