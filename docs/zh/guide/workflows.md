# 实战工作流

这一页给出可直接照着用的工作流配方。核心理念只有一句：**有多少人工，就有多少智能** —— 把上下文、技能、工具边界和验收标准写清楚，智能体就能稳定复现结果。

## 1. 研究调研 → 带来源的简报

准备：
- 工具集：`web`（`web_search` / `web_fetch`）、`file`、可选 `browser`；
- 技能：安装检索/引用相关技能（Workbench → Skills 在线检索，或 `deapth skills install`）；
- 规则：要求所有事实给出链接来源、无法确认时明确说明。

提示词示例：

```text
调研 <主题> 最近 30 天的关键进展。要求：
1. 先列 3-5 个检索词并实际搜索；
2. 只采用可打开的来源，按「结论 → 证据链接」输出；
3. 不确定的内容标注「待验证」；
4. 最后写入 ~/workspace/report.md 并在回复里附上来源清单。
```

桌面端会渲染来源/文件更改清单；可点击打开或复制。用 **Done 摘要** 检查工具调用与耗时，用 **Trace** 查看每步来源。

## 2. 代码阅读与改造

```bash
deapth --in /path/to/project run "先读 README 与目录结构，找到 <模块> 的实现，给出改动计划并等待我确认"
```

确认后再执行：

```text
按计划修改，要求：
- 改前先复述影响面；
- 使用 patch 做精确修改；
- 运行测试并把失败日志贴出来；
- 最终用 diff 总结改动。
```

建议配置：
- 审批模式 `smart` 或 `manual`，文件写入/危险命令会请求确认；
- 开启 `--checkpoints` 在破坏性文件操作前创建检查点；
- 工作目录通过 `deapth --in` 或 Workspace 的 `projectDir` 固定。

## 3. 文档/表格批处理

```text
读取 <目录> 下的所有 xlsx 订单表，按以下规则合并：
- 去重键：订单号；
- 计算「金额 = 单价 × 数量 × (1 - 折扣)」；
- 输出合并结果到 merged.xlsx，并给我一行汇总。
```

可配合文件工具（read/write/patch/search）、Python 执行（`code_execution` 工具集）或 `xlsx` 技能。大文件建议先落盘再处理，避免一次塞进上下文。

## 4. 浏览器自动化与预览

- 需要真实网页交互时启用 `browser` 工具集（`browser_exec` 等基于 CDP），或使用桌面端右侧 **Preview** 打开网页预览；
- 凭据填写可通过 Vault/Secrets，避免把密码写进提示词；
- 需要桌面级操作时可使用 Computer Use（依赖 `cua-driver`）。

## 5. 多步骤/多天任务：Workspace + 记忆 + Cron

1. **Workspace** 按项目/主题隔离会话与产物；
2. 把稳定事实写入 `memory` 或 `user`（Workbench → Memory 卡片编辑，长期有效），临时上下文放 `transient`；
3. 用 **Cron** 定期执行：

```text
每天 9:00 汇总项目进展：读取最近会话/文件变化，生成 5 条要点，写入 workspace 的 daily.md；若没有变化则简要说明。
```

Cron 表单可固定 skills / toolsets / workdir / 模型（pinned），执行后可在 Recent executions → View result 查看并复制结果。

## 6. 子代理并行调研

把大任务拆给多个子代理：

```text
使用 delegation 并行分析 3 个方案：A/B/C 各派一个子代理，分别给出优缺点、成本、风险；你负责汇总对比表并给出推荐。
```

可通过 Delegation 设置并发、超时、最大深度与摘要字符预算；实时子代理活动在对话与 Trace 中查看。

## 7. Profile 隔离：工作 / 个人 / 研究

- Profile 之间配置、技能、MCP、插件、记忆、会话完全隔离；
- 新建 Profile 时填写 persona（Identity / Soul / Rules / Tools），并选择从 default 或已有 Profile 拷贝 config/skills/mcp/plugins/persona；
- 在 Profiles → Configure 中为每个 Profile 单独启用/禁用技能、MCP 服务器与插件。

## 8. 语音交互

- Voice 设置里选择本地或云 provider；
- 桌面端点击输入框麦克风录音 → 停止 → 转写 → 自动填入输入框；
- TTS 可通过 Voice 设置 + Test TTS 或 `text_to_speech` 工具验证；本地 macOS 使用系统 `say`，Linux 需 `espeak`；本地 STT 需要 `whisper` CLI。

## 9. GUI 定制

- Appearance：4 套主题 + 强调色 + 字号 + 密度；
- Glass effect：开启毛玻璃与模糊强度（4–32px）；
- Chat background image：选择本地图片并调节透明度，浅色主题也能保持文字可读；
- 主题 JSON 可导入/导出，便于团队共享配色。

## 10. 验收清单（把“人工”变成质量）

- 让 Agent 在结束前运行测试/检查并贴出结果；
- 开启 `agent.verify_on_stop` 在停止前执行验证；
- 重要变更要求输出「改动摘要 + 验证命令 + 结果」；
- 失败时查看 Trace 定位是模型、工具、权限还是网络问题。
