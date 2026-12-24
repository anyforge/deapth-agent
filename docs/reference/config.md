# config.yaml Reference

Common configuration sections (source of truth: `packages/boot/app-boot/src/config.ts`).

## model / model_providers
See [Models & Providers](/guide/models).

## agent / llm

| Key | Default | Description |
| --- | --- | --- |
| `agent.max_turns` | 500 | Max model calls per turn |
| `agent.max_iterations` | — (unlimited) | Tool iteration budget |
| `agent.auto_recovery_cycles` | 5 | Auto-recovery cycles |
| `agent.verify_on_stop` | false | Verify before stopping |
| `llm.max_retries` | 3 | Retries per model call |
| `llm.retry_base_delay_ms` | 2000 | Backoff base |
| `llm.retry_max_delay_ms` | 60000 | Backoff cap |
| `llm.streaming_idle_timeout_seconds` | 120 | Streaming idle timeout |
| `llm.api_timeout_seconds` | 300 | Per-request max timeout |

All hot-applied.

## tools / approvals

| Key | Default | Description |
| --- | --- | --- |
| `tools.max_parallel` | 8 | Tool parallelism |
| `tools.execution_timeout_seconds` | 300 | Default tool timeout |
| `tools.check_fn_ttl_ms` | 30000 | Availability probe TTL |
| `approvals.mode` | smart | manual / smart / off |
| `approvals.timeout` | 300 | Approval timeout (s) |
| `approvals.cron_mode` | deny | Unattended cron policy |
| `approvals.denial_breaker_threshold` | 3 | Consecutive denial breaker |

## delegation
See Desktop Agents settings: `max_iterations`, `max_spawn_depth`, `max_concurrent_children`, `child_timeout_seconds`, `inherit_mcp_toolsets`, `max_summary_chars`, `oneshot_max_children`, `subagent_auto_approve`, `auto_resume`, `auto_resume_deadline_minutes`, `resumable_ttl_hours`, `max_resumable`, `worktree_isolation`.

## memory
`memory.mode` (standard/simple/advanced), `entry_max_chars` (1000), `archive_enabled` (true), `transient.enabled` (true), `transient.ttl_days` (7).

## skills
`create_dir`, `auto_load`, `write_approval`, `ledger` (true), `project_discovery` (true), `market.*`.

## mcp
`discovery_timeout` (10s), `connect_timeout` (30s), `call_timeout`, `retry_attempts` (0), `retry_delay_ms` (500).

## computer_use

| Key | Default | Description |
| --- | --- | --- |
| `computer_use.autostart` | false | Windows-only opt-in logon task for `cua-driver-serve`; false keeps driver on-demand (no Scheduled Task). Enable for SSH/Session 0; registration needs UAC. |
| `computer_use.cua_telemetry` | false | Upstream cua-driver PostHog telemetry is disabled by default; set true to opt in. |

## cron
`tick_interval_seconds` (60), `catch_up_missed` (true), `script_timeout_seconds` (3600), `script_kill_grace_seconds` (5), `grace_min_seconds` (120), `grace_max_seconds` (7200), `oneshot_grace_seconds` (120).

## plugins
`enabled`, `disabled`, `clone_timeout_seconds` (120).

## voice
`mode` (off/on/all/voice_only), `stt_provider/stt_model/stt_base_url/stt_key_env/stt_language`, `tts_provider/tts_model/tts_voice/tts_base_url/tts_key_env`.

Other sections: `compression.*`, `memory.ontology.*`, `system_prompt.*`, `web.*`, `browser.*`, `terminal.*`, `sessions.*`, `security.*`, `logging.*`, `i18n.*`, `skin.*`.

Validate with `deapth config validate`.
