# Security & Approvals

Deapth runs locally but still enforces clear boundaries: approval gates, Secrets management, tool toggles, timeouts and denial breakers.

## Approval modes

```yaml
approvals:
  mode: smart          # manual | smart | off
  timeout: 300
  cron_mode: deny      # deny | approve
  denial_breaker_threshold: 3
```

- **manual**: always ask before dangerous operations;
- **smart**: guardian policy evaluation (falls back to human approval if no guardian);
- **off**: auto-approve (YOLO; only for isolated environments).

Switch in Desktop **Agents & Tools → Approvals & tools** (hot). CLI supports `--yolo` / `--safe-mode`.

- `timeout`: approval timeout in seconds, fail-closed;
- `cron_mode`: unattended cron policy (deny/approve);
- `denial_breaker_threshold`: consecutive guardian denials before breaking (0 disables).

## Secrets & Env

Desktop **Workbench → Secrets & Env**:

- Lists `.env` and relevant process env variables with references;
- **Add secret** writes `~/.deapth/.env` (`0600`);
- **Edit** loads the current value on demand for update;
- **Delete** removes and refreshes model credentials;
- Provider `Key env var` can pick from secret names or be typed.

Never store raw API keys in `config.yaml` or commit them. Providers, MCP and Voice support `key_env`.

## Tool toggles

**Agents & Tools → Tool & approval settings** lets you filter and enable/disable tools (persisted in `agent.disabled_tools`), plus concurrency/timeout/probe TTL settings.

## Isolation

- Each profile has its own `.env`, skills, MCP, plugins, memory and sessions;
- Workspaces can have independent approval policies;
- Workspace files/artifacts are separated with sandbox write boundaries.

## File & command safety

- Tool calls are subject to approvals, scope, path sandbox and dangerous-command detection;
- `skill_manage` writes go through the approval gate when `skills.write_approval` is enabled;
- MCP installs validate commands/args and block known malicious shell/persistence patterns;
- Logs and diagnostics redact sensitive fields by configuration.
