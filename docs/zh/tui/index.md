# TUI 终端界面

Deapth TUI 是基于 Ink（终端 React）的全屏交互界面，适合在终端中长时间使用，与网关共享同一套会话、技能、记忆和配置。

## 启动

```bash
deapth                    # 默认进入 TUI（终端交互）
deapth chat
node apps/deapth-tui/bin/deapth-tui.mjs
```

桌面端连接的是同一网关协议，因此 TUI 与 Desktop 可以共享会话数据（注意同一 Profile 单网关锁）。

## 界面结构

- **顶部/状态栏**：连接状态、模型/provider、上下文用量、缓存命中率、语音与后台任务状态；
- **对话区**：用户消息、思考、工具调用（分类图标 + 时长）、中间回复、最终回复、来源/文件更改清单；
- **输入区**：多行输入、斜杠命令面板、@ 路径补全、语音按钮；
- **侧栏/浮层**：会话列表、工作区切换、设置/模型菜单、审批与澄清弹窗；
- **Done 摘要**：每轮结束显示耗时、工具次数、首 token 时间、token 统计与中间过程，可按序展开。

## 常用交互

| 操作 | 说明 |
| --- | --- |
| `Enter` | 发送消息（输入法组字中不会误发送） |
| `Shift+Enter` | 输入换行（终端支持时） |
| `/` | 打开斜杠命令面板 |
| `@` | 文件/路径补全 |
| `Esc` | 关闭菜单/弹窗/中断当前回复 |
| 模型菜单 | 切换 provider/model 与 reasoning effort（off…max） |
| 语音按钮 | 语音输入（STT 按 Voice 配置） |
| Trace/详情 | 查看每轮思考、工具、中间回复与最终回复 |

## 斜杠命令

常用命令包括：

- `/learn`：从当前对话学习/创建技能；
- `/skills`：列出/搜索技能；
- `/compress`：压缩当前上下文；
- `/approve` / `/deny`：审批应答；
- `/cron`：查看/管理定时任务；
- `/model`、`/config` 等配置命令；
- 已安装技能可以注册自己的斜杠命令。

完整列表见 [斜杠命令参考](/zh/reference/slash)，以运行时 `/help` 输出为准。

## 会话恢复与持久化

- 会话事件、消息元数据（来源、文件更改）、Done 摘要会落盘；
- `--resume <id>`、`--continue` 可恢复历史会话；
- 显示态快照（`display/snapshot`）保证恢复后的渲染与当时一致。

## TUI vs GUI

| 场景 | 推荐 |
| --- | --- |
| 服务器 / SSH / 纯终端 | TUI |
| 脚本化与流水线 | CLI `deapth run` |
| 桌面环境、图形化设置与多标签 | Deapth Desktop GUI |
| 需要查看浏览器预览/图片/更丰富可视化 | Deapth Desktop GUI |

> 同一 Profile 下桌面端与 TUI 共享网关锁：如需同时运行，可让 TUI 附加到桌面网关（`--gateway auto`），或使用不同 Profile。
