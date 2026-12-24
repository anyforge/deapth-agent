# 快速开始

本页用 5 分钟带你完成第一次对话、第一次工具调用，并了解 CLI / TUI / Desktop 三种入口。

## 1. 配置模型

```bash
deapth config set model.provider deepseek
deapth config set model.model deepseek-chat
deapth config set model.base_url https://api.deepseek.com/v1
deapth config set model.key_env DEEPSEEK_API_KEY
```

在 `~/.deapth/.env` 写入密钥：

```bash
DEEPSEEK_API_KEY=sk-xxxx
```

或者直接使用桌面端 **Workbench → Models & Providers** 配置，支持自动探测 `/models` 列表与模型能力（视觉/上下文/最大输出）。

## 2. 第一次对话

```bash
# 单次查询
deapth run "用三句话介绍 Deapth Agent"

# 交互式 TUI
deapth
# 或显式启动
deapth chat

# 指定模型/推理强度
deapth run -m deepseek-chat --reasoning high "分析这个仓库的结构"
```

## 3. 让 Agent 使用工具

Deapth 默认启用一组工具集，例如文件、终端、Web 搜索等：

```bash
deapth run "读取 README.md，总结项目的三个特点，写入 /tmp/summary.md"
deapth run "搜索最新的 TypeScript 版本发布信息并给出链接"
```

工具执行与你当前的权限/审批模式有关：默认 `approvals.mode: smart`（需要时询问），也可以在会话中临时使用 `--yolo` 或 `--safe-mode`。

## 4. 使用技能（Skills）

```bash
# 查看本地技能
deapth skills list
# 查看技能内容
deapth skills view <skill-name>
# 创建新技能
deapth skills create my-skill --description "My first skill"
# 在线搜索
deapth skills search pdf --source skillhub,modelscope
# 安装
deapth skills install skillhub:pdf
```

桌面端 **Workbench → Skills** 支持更完整的 ZIP 上传、分类管理与在线检索安装。

## 5. 使用 MCP

桌面端 **Workbench → MCP Servers** 可直接粘贴 JSON 添加服务器：

```json
{"mcpServers":{"filesystem":{"command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","/path/to/project"]}}}
```

CLI 也可以管理 MCP：

```bash
deapth mcp list
deapth mcp test filesystem
```

## 6. 定时任务

```bash
deapth cron create --name "morning-briefing" --schedule "0 9 * * *" --prompt "总结今天的项目进展"
deapth cron list
```

桌面端 **Workbench → Cron** 提供完整表单、执行记录和结果查看。

## 7. 启动桌面端

```bash
deapth gui      # 打开已安装的 Deapth Desktop
```

桌面端会自动启动/复用本地网关，进入主界面即可开始对话。右上角齿轮打开 Workbench，可配置 Models、Secrets、Agents、Voice、Skills、MCP、Plugins、Memory、Cron、Workspaces、Profiles、Gateways 与 About。

> 没有用安装器、直接从源码 checkout 运行时，用 `pnpm gui:dev`（构建 `deapth-gui` 并启动 Electron）。

## 下一步

- [核心配置](/zh/guide/configuration)
- [模型与提供商](/zh/guide/models)
- [CLI 命令行](/zh/cli/)
- [GUI 桌面端](/zh/gui/)
