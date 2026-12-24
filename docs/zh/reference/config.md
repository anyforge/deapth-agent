# config.yaml 参考

本页列出常用配置段与默认值；实际以源代码 `packages/boot/app-boot/src/config.ts` 为准。

## model / model_providers

见 [模型与提供商](/zh/guide/models)。

## agent / llm

| 键 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `agent.max_turns` | number | 500 | 单 turn 最大模型调用次数 |
| `agent.max_iterations` | number | —（不限） | 工具迭代预算 |
| `agent.auto_recovery_cycles` | number | 5 | 自动恢复周期 |
| `agent.verify_on_stop` | bool | false | 停止前验证 |
| `llm.max_retries` | number | 3 | 单次模型调用重试次数 |
| `llm.retry_base_delay_ms` | number | 2000 | 指数退避基础延迟 |
| `llm.retry_max_delay_ms` | number | 60000 | 退避上限 |
| `llm.streaming_idle_timeout_seconds` | number | 120 | 流式 idle 超时 |
| `llm.api_timeout_seconds` | number | 300 | 单次请求最大超时 |

以上均支持运行时热更新。

## tools / approvals

| 键 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `tools.max_parallel` | number | 8 | 工具并行上限 |
| `tools.execution_timeout_seconds` | number | 300 | 默认工具超时 |
| `tools.check_fn_ttl_ms` | number | 30000 | 可用性探测缓存 TTL |
| `approvals.mode` | string | smart | manual / smart / off |
| `approvals.timeout` | number | 300 | 审批超时（秒） |
| `approvals.cron_mode` | string | deny | 无人值守 cron 策略 |
| `approvals.denial_breaker_threshold` | number | 3 | 连续拒绝熔断阈值 |

## delegation

见 [Agents 设置](/zh/gui/)：`max_iterations`、`max_spawn_depth`、`max_concurrent_children`、`child_timeout_seconds`、`inherit_mcp_toolsets`、`max_summary_chars`、`oneshot_max_children`、`subagent_auto_approve`、`auto_resume`、`auto_resume_deadline_minutes`、`resumable_ttl_hours`、`max_resumable`、`worktree_isolation`。

## memory

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `memory.mode` | standard | standard / simple / advanced |
| `memory.entry_max_chars` | 1000 | 单条记忆最大字符 |
| `memory.archive_enabled` | true | 清理时保留归档 |
| `memory.transient.enabled` | true | 启用 transient 层 |
| `memory.transient.ttl_days` | 7 | transient TTL 天数 |

## skills

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `skills.create_dir` | `~/.deapth/skills` | 技能根目录 |
| `skills.auto_load` | `[]` | 始终注入全文的技能 |
| `skills.write_approval` | false | 技能写操作审批门 |
| `skills.ledger` | true | 技能加载账本 |
| `skills.project_discovery` | true | 发现已 trust 的项目本地技能 |
| `skills.market.*` | — | 技能市场配置（enabled/timeout/providers/install limits） |

## mcp

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `mcp.discovery_timeout` | 10 | tools/list 探测超时（秒） |
| `mcp.connect_timeout` | 30 | initialize 握手超时（秒） |
| `mcp.call_timeout` | 跟随 connect | tools/call 超时（秒） |
| `mcp.retry_attempts` | 0 | 探测重试次数 |
| `mcp.retry_delay_ms` | 500 | 重试间隔 |

## computer_use

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `computer_use.autostart` | false | 仅 Windows：opt-in 注册 `cua-driver-serve` 登录任务；false 为按需启动（不创建计划任务）。SSH/Session 0 场景开启；注册需要 UAC。 |
| `computer_use.cua_telemetry` | false | 默认关闭 cua-driver 上游 PostHog 遥测；设为 true 才开启。 |

## cron

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `cron.tick_interval_seconds` | 60 | 调度 tick 间隔 |
| `cron.catch_up_missed` | true | 默认补跑错过任务 |
| `cron.script_timeout_seconds` | 3600 | 脚本任务超时 |
| `cron.script_kill_grace_seconds` | 5 | 终止脚本宽限 |
| `cron.grace_min_seconds` | 120 | catch-up 宽限下限 |
| `cron.grace_max_seconds` | 7200 | catch-up 宽限上限 |
| `cron.oneshot_grace_seconds` | 120 | 一次性任务过期宽限 |

## plugins

| 键 | 说明 |
| --- | --- |
| `plugins.enabled` | 显式启用名单 |
| `plugins.disabled` | 禁用名单（优先） |
| `plugins.clone_timeout_seconds` | 插件下载/克隆超时（默认 120s） |

## voice

| 键 | 说明 |
| --- | --- |
| `voice.mode` | 默认语音模式：off / on / all / voice_only |
| `voice.stt_provider` | local / openai / groq / siliconflow / dashscope / custom |
| `voice.stt_model` / `stt_base_url` / `stt_key_env` / `stt_language` | STT 配置 |
| `voice.tts_provider` / `tts_model` / `tts_voice` / `tts_base_url` / `tts_key_env` | TTS 配置 |

## 其他常用配置段

- `compression.*`：上下文压缩阈值、比例、保护轮数、摘要预算；
- `memory.ontology.*`：本体/知识图谱限制；
- `system_prompt.*`：persona、extra_instructions、workspace_snapshot、budget；
- `web.*`：搜索/抓取 provider、缓存、超时；
- `browser.*` / `terminal.*`：浏览器与终端后端（docker/ssh 等）；
- `sessions.*` / `security.*` / `logging.*` / `i18n.*` / `skin.*` 等。

修改后可用 `deapth config validate` 校验。
