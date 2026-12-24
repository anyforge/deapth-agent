# 工具与工具集

Deapth 通过**工具集（toolsets）**控制 Agent 可用的工具。可在 `agent.enabled_toolsets / disabled_toolsets` 配置，也可在 CLI 用 `--toolsets`，或在桌面端 **Agents & Tools → Tools** 单独启用/禁用工具（持久化到 `agent.disabled_tools`）。

## 常用工具集

| 工具集 | 包含工具 | 说明 |
| --- | --- | --- |
| `file` | `read_file`, `write_file`, `patch`, `search_files` | 文件读取/写入/模糊替换/内容与文件名搜索 |
| `terminal` | `terminal`, `process_manage` | 终端命令与后台进程管理 |
| `web` | `web_search`, `web_fetch` | Web 搜索与页面抓取 |
| `search` | `web_search` | 仅搜索，不含抓取 |
| `skills` | `skills_list`, `skill_view`, `skill_manage`, `skill_market` | 技能发现、查看、增删改查、市场检索 |
| `memory` | `memory`, `memory_search`, `memory_get`, `memory_timeline`, `memory_recall`, `memory_admin` | 分层记忆读写、检索、维护 |
| `session_search` | `session_search` | 检索历史会话（FTS5） |
| `delegation` | `delegate_task` | 派发子代理并行处理子任务 |
| `cronjob` | `cronjob_manage` | 定时任务管理 |
| `todo` | `todo_list` | 多步骤任务计划与跟踪 |
| `clarify` | `clarify` | 向用户提出澄清问题 |
| `code_execution` | `execute_code` | 运行 Python 脚本并调用工具（PTC） |
| `vision` | `vision_analyze` | 图片理解（依赖视觉模型能力） |
| `video` | `video_analyze` | 视频分析（按需启用） |
| `image_gen` | `image_generate` | 图片生成 |
| `video_gen` | `video_generate` | 视频生成 |
| `tts` | `text_to_speech` | 文字转语音 |
| `browser` | `browser_exec`, `browser_cdp`, `browser_dialog`, `browser_vault` 等 | 基于 CDP 的浏览器自动化 |
| `computer_use` | `computer_use` / `mcp__cua-driver-mcp__*` | 后台桌面控制（依赖 cua-driver） |
| `workflow` | `workflow`, `ralph` | 子代理工作流编排与 Ralph 循环（按需启用） |
| `connections` | `manage_connections` | 远程连接器发现、执行与授权 |

另有组合工具集如 `deapth-cli`（完整交互工具集）、`deapth-cron`（定时任务默认工具集）、`coding`、`debugging`、`safe` 等。

## 内置工具速查

| 工具 | 说明 |
| --- | --- |
| `terminal` | 执行 Shell 命令，受审批与超时限制 |
| `read_file` / `write_file` / `patch` / `search_files` | 文本文件读写与精确/模糊修改 |
| `web_search` / `web_fetch` | 检索与网页内容提取 |
| `skills_list` / `skill_view` / `skill_manage` | 技能的列出、读取与批量原子写操作 |
| `memory` / `memory_search` / `memory_recall` | 记忆读写、检索、按预算召回 |
| `delegate_task` | 创建隔离上下文的子代理并返回摘要 |
| `cronjob_manage` | 创建/更新/暂停/恢复/运行/删除定时任务 |
| `todo_list` | 任务清单跟踪 |
| `clarify` | 向用户澄清需求 |
| `execute_code` | 运行 Python 脚本，可调用工具（PTC 模式） |
| `vision_analyze` / `video_analyze` | 图片/视频分析 |
| `text_to_speech` | 文字转语音（使用 Voice 配置） |

## 工具输出与安全

- 工具结果超长会被截断为 head+tail 并溢出到 spillover 文件，避免撑爆上下文；
- 审批门对危险命令、写操作、工具审批等进行拦截/询问；
- 文件工具受安全路径 scope（`security.*`）与 Workspace 沙箱边界约束；
- 工具调用记录进入 Trace、Done 摘要与会话事件日志。

## 配置示例

```yaml
agent:
  enabled_toolsets: [deapth-cli]
  disabled_toolsets: []
  disabled_tools: []
  max_turns: 500
  verify_on_stop: false

tools:
  max_parallel: 8
  execution_timeout_seconds: 300
  check_fn_ttl_ms: 30000
```

CLI 临时选择工具集：

```bash
deapth run --toolsets web,file "调研这个主题并写入文件"
deapth run -t safe "只做只读分析"
```
