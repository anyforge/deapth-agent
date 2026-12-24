# Settings Overview (Workbench / config.yaml)

Every Workbench field, its default, purpose and how it applies. Source of truth: `packages/boot/app-boot/src/config.ts` and services.

## Models & Providers

| Field | Description |
| --- | --- |
| `model.provider` / `model.model` | Active provider and model |
| `model.base_url` / `key_env` / `api_key` | Endpoint / key env / inline key |
| `model.temperature` / `top_p` / `max_tokens` / `context_length` | Generation and context params |
| `model.reasoning_effort` | `off` `minimal` `low` `medium` `high` `xhigh` `max` |
| `model_providers.<slug>.*` | Additional provider config |
| `model_capabilities.<model>.*` | Persisted vision/context_length/max_tokens |

Model switching uses `model.select` to apply capabilities together. Test / Detect models call `/models` and persist results.

## Secrets & Env

Not in `config.yaml`; manages the profile `.env` and process env: Add / Edit (loads current value on demand) / Delete; referenced by provider/MCP/Voice `key_env`.

## Agents & Tools

| Field | Default | Description |
| --- | --- | --- |
| `agent.max_turns` | 500 | Max model calls per turn |
| `agent.max_iterations` | empty (unlimited) | Tool iteration budget |
| `agent.auto_recovery_cycles` | 5 | Auto-recovery cycles |
| `agent.verify_on_stop` | false | Verify before stop |
| `llm.max_retries` | 3 | Retries per model call |
| `llm.retry_base_delay_ms` | 2000 | Backoff base |
| `llm.retry_max_delay_ms` | 60000 | Backoff cap |
| `llm.streaming_idle_timeout_seconds` | 120 | Streaming idle timeout |
| `llm.api_timeout_seconds` | 300 | Max request timeout |
| `tools.max_parallel` | 8 | Tool parallelism |
| `tools.execution_timeout_seconds` | 300 | Default tool timeout |
| `tools.check_fn_ttl_ms` | 30000 | Availability probe TTL |
| `approvals.mode` | smart | `manual`/`smart`/`off` |
| `approvals.timeout` | 300 | Approval timeout (s) |
| `approvals.cron_mode` | deny | Unattended cron policy |
| `approvals.denial_breaker_threshold` | 3 | Consecutive denial breaker |

All hot-applied. Delegation fields are also hot-applied:

### Delegation (Subagents)

`delegation.max_concurrent_children`, `max_iterations`, `child_timeout_seconds`, `max_spawn_depth`, `max_summary_chars`, `oneshot_max_children`, `subagent_auto_approve`, `auto_resume`, `auto_resume_deadline_minutes`, `resumable_ttl_hours`, `max_resumable`, `worktree_isolation`, `inherit_mcp_toolsets`. Live activity appears in transcript/Trace.

## Appearance (desktop localStorage)

Language, UI/chat font sizes, accent color, themes (Graphite/Midnight/Paper/Terminal), reduce transparency/motion, density, glass effect toggle + blur intensity, chat background image + opacity, theme import/export.

## Vision capabilities

`model.capabilities` drives Models cards and model menu; `context_length` drives compaction/status bar; `vision` drives vision/video tools; `max_tokens` drives output limit.

## Voice
See [Voice](/guide/voice); hot-applied.

## MCP
`mcp.discovery_timeout`, `connect_timeout`, `call_timeout`, `retry_attempts`, `retry_delay_ms` — hot.

## Skills
`skills.create_dir`, `auto_load`, `write_approval`, `ledger`, `project_discovery`, `market.*` — startup-time (restart gateway after changes; market source add/toggle is hot).

## Plugins
`plugins.enabled`, `plugins.disabled` (startup-time); `plugins.clone_timeout_seconds` (live for downloads). Plugins page also supports ZIP upload, online search/install, delete, UI preview.

## Memory
`memory.mode`, `entry_max_chars`, `archive_enabled`, `transient.enabled`, `transient.ttl_days` — hot; grouped cards, multi-line add, inline edit/delete, search.

## Cron
`cron.tick_interval_seconds`, `catch_up_missed`, `script_timeout_seconds`, `script_kill_grace_seconds`, `grace_min_seconds`, `grace_max_seconds`, `oneshot_grace_seconds` — hot (tick re-arms timer). See [Cron](/cron/).

## Workspaces / Profiles / Gateways
- Workspaces: Reload, new, Use/Rename/Remove; bind projectDir via CLI.
- Profiles: Reload, new (persona Identity/Soul/Rules/Tools + copy assets), Configure (skills/MCP/plugins), Switch/Rename/Delete.
- Gateways: Local/remote cards with version, Restart gateway, new remote with probe-before-save.
- About: version, Check updates, Copy diagnostics, Run doctor, logs path, vertical OS permissions list.
