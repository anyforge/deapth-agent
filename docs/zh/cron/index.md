# 定时任务 Cron

Cron 让 Agent 按计划自动执行任务，并将每次执行记录与输出落盘，可在 CLI、TUI、GUI 中管理。

## 任务模型

任务字段来自 `CronJob`：

- `name`、`schedule`（cron 表达式或自然语言）、`prompt`；
- `deliver`（`local` / `origin` / `all` 等投递目标）；
- `repeat`（最大运行次数，空为不限）；
- `skills`（固定加载的技能）；
- `enabled_toolsets`（限制可用工具集）；
- `context_from`（从指定会话带入上下文）；
- `workdir`、`timezone`；
- `script` / `no_agent`（脚本模式或纯脚本任务）；
- `catch_up`（补跑错过）；
- `continuity`、`attach_to_session`、`pinned`（固定 provider/model）、`wrap_response`。

## GUI 创建（Hermes 风格完整表单）

Workbench → Cron → New cron job：

- Job name、Schedule（带快捷预设：每小时、每 2 小时、每天 9 点、工作日、每周、每天 18:30）；
- Prompt 多行编辑器、Script（可选）；
- Deliver to、Repeat、Skills、Enabled toolsets、Context from sessions；
- Workdir、Timezone、Wrap response；
- Options：Catch up missed runs / Continuity / Attach to session / Pin model / No agent；
- 编辑已有任务会自动回填全部字段。

## 执行记录

Recent executions 区域：

- 可滚动卡片列表（最多 50 条）；
- 每条显示任务名、状态（ok/error/timeout/missed/cancelled）、触发方式、起止时间、输出字符数、错误摘要；
- **View result**：弹出模态对话框查看该任务最近保存的输出，支持 **Copy** 复制内容，Esc/遮罩关闭。

## CLI

```bash
deapth cron list
deapth cron create --name "daily-report" --schedule "0 9 * * *" --prompt "..."
deapth cron pause <id>
deapth cron resume <id>
deapth cron run <id>
deapth cron remove <id>
deapth cron status
deapth cron history <id>
```

## 调度配置

```yaml
cron:
  tick_interval_seconds: 60
  catch_up_missed: true
  script_timeout_seconds: 3600
  script_kill_grace_seconds: 5
  grace_min_seconds: 120
  grace_max_seconds: 7200
  oneshot_grace_seconds: 120
```

Workbench → Cron scheduler settings 修改后会热应用（tick interval 变化会重建定时器）。

## 存储

任务、审计库与输出在 `~/.deapth/cron/`：`jobs.json`、`executions.db`、`output/<job-id>/<timestamp>.md`、`deliveries/`。
