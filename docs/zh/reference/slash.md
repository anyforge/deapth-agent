# 斜杠命令参考

TUI / 桌面端输入 `/` 打开命令面板，也可以直接输入以下核心斜杠命令（技能可注册额外斜杠命令）：

| 命令 | 说明 |
| --- | --- |
| `/learn [request]` | 从目录、URL、刚才的操作或笔记中学习并沉淀为可复用的技能 |
| `/compress` | 压缩当前会话上下文（触发 compaction 并展示摘要） |
| `/skills` | 列出已安装技能 |
| `/sessions` | 列出当前存活与持久化会话 |
| `/memory [text]` | 查看 MEMORY / USER；带文本则追加到 MEMORY |
| `/model` | 显示当前 provider 与模型名 |
| `/usage` | 显示当前会话 token 用量 |
| `/cron [list\|pause\|resume\|run\|remove\|history] <job>` | 查看与管理定时任务及执行历史 |
| `/tools [list\|enable\|disable] [name...]` | 列出或切换工具可用性 |
| `/approve [once\|session\|always\|all]` | 批准待审批操作 |
| `/deny [all] [reason]` | 拒绝待审批操作（可带原因） |
| `/help` | 显示所有可用斜杠命令 |
| `/<skill-name> ...` | 调用同名技能 |

> 具体命令以运行时 `/help` 输出为准；插件可通过 `registerSlashCommand` 添加自定义命令（需 `slash` 权限）。
