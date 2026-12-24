# 设置项总览（Workbench / config.yaml）

本页列出设置页所有配置字段、默认值、作用与生效方式，便于逐项核对。实际默认值以 `packages/boot/app-boot/src/config.ts` 与各服务为准。

## Models & Providers

| 字段 | 说明 |
| --- | --- |
| `model.provider` / `model.model` | 当前 provider 与模型 |
| `model.base_url` / `model.key_env` / `model.api_key` | 端点 / 密钥环境变量 / 内联密钥 |
| `model.temperature` / `top_p` / `max_tokens` / `context_length` | 生成参数与上下文窗口 |
| `model.reasoning_effort` | `off` `minimal` `low` `medium` `high` `xhigh` `max` |
| `model_providers.<slug>.*` | 追加提供商配置（base_url/key_env/model/models/api_key 等） |
| `model_capabilities.<model>.*` | 检测并持久化的 vision/context_length/max_tokens |

切换模型通过 `model.select` 同时应用该模型能力。Test / Detect models 会调用 `/models` 并持久化结果。

## Secrets & Env

非 `config.yaml` 字段；操作 Profile `.env` 与进程环境变量：Add / Edit（按需读取值）/ Delete；被 provider/MCP/Voice 的 `key_env` 引用。

## Agents & Tools

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `agent.max_turns` | 500 | 单 turn 最大模型调用数 |
| `agent.max_iterations` | 空（不限） | 工具迭代预算 |
| `agent.auto_recovery_cycles` | 5 | 自动恢复周期 |
| `agent.verify_on_stop` | false | 停止前验证 |
| `llm.max_retries` | 3 | 单次模型调用重试 |
| `llm.retry_base_delay_ms` | 2000 | 指数退避基础延迟 |
| `llm.retry_max_delay_ms` | 60000 | 退避上限 |
| `llm.streaming_idle_timeout_seconds` | 120 | 流式 idle 超时 |
| `llm.api_timeout_seconds` | 300 | 请求最大超时 |
| `tools.max_parallel` | 8 | 工具并行上限 |
| `tools.execution_timeout_seconds` | 300 | 默认工具超时 |
| `tools.check_fn_ttl_ms` | 30000 | 可用性探测缓存 |
| `approvals.mode` | smart | `manual`/`smart`/`off` |
| `approvals.timeout` | 300 | 审批超时（秒） |
| `approvals.cron_mode` | deny | 无人值守 cron 策略 |
| `approvals.denial_breaker_threshold` | 3 | 连续拒绝熔断阈值 |

以上均热更新。Delegation 字段见下一节，同样热更新。

### Delegation（Subagents）

`delegation.max_concurrent_children`、`max_iterations`、`child_timeout_seconds`、`max_spawn_depth`、`max_summary_chars`、`oneshot_max_children`、`subagent_auto_approve`、`auto_resume`、`auto_resume_deadline_minutes`、`resumable_ttl_hours`、`max_resumable`、`worktree_isolation`、`inherit_mcp_toolsets`。实时子代理活动在对话与 Trace 中查看。

## Appearance（桌面端本地存储）

语言、界面字号、聊天字号、强调色、主题（Graphite/Midnight/Paper/Terminal）、减少透明、减少动效、密度、毛玻璃开关与模糊强度、聊天背景图与透明度、自定义主题导入导出。保存在浏览器/桌面 localStorage。

## Models 能力与 Vision

`model.capabilities` RPC 返回值用于 Models 页面卡片与模型菜单；`context_length` 驱动上下文压缩与状态栏，`vision` 驱动视觉/视频工具，`max_tokens` 驱动输出限制。

## Voice

见 [语音配置](/zh/guide/voice)；字段：`voice.mode`、`stt_provider/stt_model/stt_base_url/stt_key_env/stt_language`、`tts_provider/tts_model/tts_voice/tts_base_url/tts_key_env`。热更新。

## MCP

`mcp.discovery_timeout`、`connect_timeout`、`call_timeout`、`retry_attempts`、`retry_delay_ms`，热更新。

## Skills

`skills.create_dir`、`auto_load`、`write_approval`、`ledger`、`project_discovery`、`market.*`。启动期配置，改动重启网关生效（market 源可通过自定义源操作热更新）。

## Plugins

`plugins.enabled`、`plugins.disabled`（启动期）；`plugins.clone_timeout_seconds`（下载插件包实时读取）。此外 Plugins 页支持上传 ZIP（Gateway/UI 插件）、在线检索安装、删除、UI 预览。

## Memory

`memory.mode`、`entry_max_chars`、`archive_enabled`、`transient.enabled`、`transient.ttl_days`，热更新；页面支持三层分组卡片、多行新建、行内编辑/删除、搜索。

## Cron

`cron.tick_interval_seconds`、`catch_up_missed`、`script_timeout_seconds`、`script_kill_grace_seconds`、`grace_min_seconds`、`grace_max_seconds`、`oneshot_grace_seconds`，热更新（tick 立即重建定时器）。任务表单字段见 [Cron](/zh/cron/)。

## Workspaces / Profiles / Gateways

- Workspaces：Reload、新建、Use/Rename/Remove；Workspace 可绑定 projectDir（CLI `deapth workspace bind-project`）。
- Profiles：Reload、新建（persona Identity/Soul/Rules/Tools + 从现有 Profile 拷贝 config/skills/mcp/plugins/persona）、Configure（技能/MCP/插件启停）、Switch/Rename/Delete。
- Gateways：Local + 远程卡片（显示版本）、Restart gateway、新建远程网关（Probe connection 真实探测失败不保存）。
- About：版本、Check updates、Copy diagnostics、Run doctor、日志路径、系统权限竖向列表。
