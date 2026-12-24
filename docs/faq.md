# FAQ

## Desktop says another gateway holds the lock

Desktop automatically probes and takes over old/unresponsive gateways. If it still reports a lock, another client (e.g. TUI) uses the same profile gateway. Close the other client, click **Restart gateway** on the Gateways page, or switch to another profile.

## Connected but no reply

1. Check current provider/model and credentials in Models & Providers;
2. Run **Test** and **Test runtime**; verify Base URL and key env;
3. Check About & Diagnostics and `~/.deapth/logs/`.

## I changed a setting — why didn't it take effect?

Most settings hot-apply immediately (approvals, tools, agent loop limits, retries, delegation, memory, cron, MCP, skill-market sources, model name/vision/context window, voice).

**Restart-only settings** (the LLM adapters / startup wiring are built once at gateway boot):

- LLM connection parameters: `model.base_url`, `api_key`, `key_env`, `models`, `temperature`, `top_p`, `max_tokens`, `reasoning_effort`, headers / `extra_body`, `fallback`, `credential_pool`, `model_providers.*`, and `llm.api_timeout_seconds` / `streaming_idle_timeout_seconds` / `credential_cooldown_*`;
- `skills.create_dir / auto_load / write_approval / project_discovery`, `plugins.enabled/disabled`, `terminal.*`;
- switching the active Profile (restart Desktop so the gateway binds to the new home).

When a restart-only setting differs from what the running gateway booted with, the Workbench shows a **Restart required** banner with a **Restart gateway** button. `model.test` still works without a restart (it reads config from disk). See [Configuration](/guide/configuration#hot-reload-vs-restart).

## Vision analysis unavailable

Ensure the active or fallback model shows `Vision ✓` in Models (or set `vision`/`context_length` manually), and the endpoint's API key exists in Secrets & Env.

## Skill ZIP rejected

Every skill directory needs `SKILL.md` with YAML frontmatter; duplicate names against installed skills are rejected; ZIP limit is 25 MB with file/uncompressed limits.

## MCP install fails

JSON must be `mcpServers`, single object, or array; stdio needs `command` (wrappers like `mcp-remote` are not allowed); HTTP auth tokens are converted to profile `.env` secrets; use **Test** on the card for details.

## How to enable skills/MCP/plugins for one profile only

Profiles → Configure on that profile: toggle Skills (moves to `skills-disabled/`), MCP (`servers.json` enabled), Plugins (`config.yaml` enable/disable lists).

## How are docs deployed?

`.github/workflows/docs.yml` builds `docs/` and deploys to GitHub Pages on pushes to `main` touching `docs/**`. For a custom domain set `DOCS_BASE=/` in the workflow and add a `CNAME` file.

## Known limitations / explicit unsupported boundaries

Some surfaces intentionally report explicit limitations instead of faking success:

- `session_search`: not supported in this runtime when called without a query; returns an explicit structured error.
- `wake.status`: wake status is reported as unsupported when no wake service is configured.
- `session.automation`: `/goal`, `/loop`, `/heartbeat` automation RPCs are not implemented in this runtime (explicit response).
- `terminal.resize`: resize is a no-op / unsupported for non-PTY backends.
- Windows sandbox: limited compared with POSIX sandboxing; use approvals and workspace boundaries on Windows.

These boundaries are verified by the automated smoke suite (`testings/smoke-tools-contract.mjs`, `testings/smoke-cleanup.mjs`).
