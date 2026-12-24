# Configuration

Core configuration lives in `~/.deapth/config.yaml` (YAML with comments). `DEAPTH_HOME` overrides the data directory; `DEAPTH_PROFILE` overrides the current profile.

## Files

| File | Purpose |
| --- | --- |
| `~/.deapth/config.yaml` | Main config: models, tools, skills, MCP, memory, cron, approvals, plugins |
| `~/.deapth/.env` | Secrets / env vars (`0600`, write-only UI display) |
| `~/.deapth/persona/persona.md` | Profile persona: Identity / Soul / Rules / Tools |
| `~/.deapth/mcp/servers.json` | MCP server configs |
| `~/.deapth/plugins/` | Plugins |
| `~/.deapth/profiles/<name>/` | Other profiles (isolated config/data) |

## Generated config template

On first install (`deapth install` / `deapth config migrate` with no existing file), `~/.deapth/config.yaml` is **created by copying `config.example.yaml`** — the same annotated v2 grouped layout, comments and top-level order (`_config_version → model → agent → tools → security → memory → runtime → system_prompt → computer_use`). `config.example.yaml` is the single source of truth for the generated file's formatting.

- Existing v2 configs: `deapth config migrate` preserves your comments, values and ordering and merges only missing defaults into the YAML Document (backup written first);
- Legacy v1 flat configs: backed up as `config.yaml.bak-<ts>` and rewritten to the canonical v2 grouped form;
- Secret values never belong in `config.yaml` — use `.env` + `key_env` (`.env` is `0600`).

## Common sections

```yaml
model:
  provider: deepseek
  model: deepseek-chat
  base_url: https://api.deepseek.com/v1
  key_env: DEEPSEEK_API_KEY
  temperature: 0.2
  top_p: 0.95
  max_tokens: 8192
  context_length: 128000
  reasoning_effort: low   # off | minimal | low | medium | high | xhigh | max

model_providers:
  openai:
    base_url: https://api.openai.com/v1
    key_env: OPENAI_API_KEY
    model: gpt-4.1

agent:
  max_turns: 500
  max_iterations: 0
  auto_recovery_cycles: 5
  verify_on_stop: false

llm:
  max_retries: 3
  retry_base_delay_ms: 2000
  retry_max_delay_ms: 60000
  streaming_idle_timeout_seconds: 120
  api_timeout_seconds: 300

tools:
  max_parallel: 8
  execution_timeout_seconds: 300
  check_fn_ttl_ms: 30000

approvals:
  mode: smart
  timeout: 300
  cron_mode: deny
  denial_breaker_threshold: 3

memory:
  mode: standard
  entry_max_chars: 1000
  archive_enabled: true
  transient:
    enabled: true
    ttl_days: 7

skills:
  create_dir: ~/.deapth/skills
  auto_load: []
  write_approval: false
  ledger: true
  project_discovery: true

mcp:
  discovery_timeout: 10
  connect_timeout: 30
  call_timeout: 30
  retry_attempts: 0
  retry_delay_ms: 500

voice:
  mode: off
  stt_provider: local
  stt_model: tiny
  tts_provider: local
```

## Environment variables

| Variable | Description |
| --- | --- |
| `DEAPTH_HOME` | Override data root (default `~/.deapth`) |
| `DEAPTH_PROFILE` | Select profile for this run |
| `DEAPTH_APP_VERSION` | Injected by Desktop for gateway/runtime version checks |
| `DEAPTH_YOLO_MODE` | Process-wide auto-approve (use carefully) |
| `DEAPTH_LOG_LEVEL` | Log level |

## Hot reload vs restart

- Hot-applied: model selection/capabilities, context window, tool concurrency/timeouts, approval timeout/mode, memory options, cron scheduler/timeouts, MCP timeouts/retries, Voice provider settings.
- Startup-only: `skills.create_dir / auto_load / write_approval / project_discovery`, `plugins.enabled/disabled` — restart the gateway after changes.

Validation: `deapth config show`, `deapth config validate`, `deapth config path`.
