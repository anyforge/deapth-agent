# Architecture & Development

Deapth is a pnpm workspace TypeScript monorepo built with tsdown:

```
vendor/                 cordis core and base deps
packages/
  boot/app-boot         config loading, service wiring, kernel wiring
  core/agent-loop       multi-step loop, tool execution, compaction, subagents
  core/memory           layered memory, index, ontology
  core/skills           skill catalog, market providers, safe ZIP install
  core/compaction       context compaction
  core/delegate         subagent delegation
  core/approval         approval gate, dangerous command detection, guardian
  core/tools            tool registry, parallelism, timeouts, truncation
  core/cron             scheduler, execution audit, outputs
  core/system-prompt    prompt assembly (persona/skills/memory/lessons)
  gateway/gateway       JSON-RPC gateway, sessions, streaming events
  llm/...               model adapters
  execution/...         shell / sandbox / subprocess
  tools/builtin-tools   built-in tools
apps/
  deapth-cli              CLI
  deapth-tui              Ink TUI
  deapth-gui              Electron + React Desktop
scripts/                installers, local desktop build, logo build, gateway launcher
testings/               smoke tests, audits, benchmarks, test helpers
```

## Build & test

```bash
pnpm install
pnpm build
pnpm test
pnpm smoke
pnpm audit:gate
pnpm gui:build
pnpm gui:smoke
```

Versioning: patch for fixes/small changes, minor for larger changes, avoid major bumps; keep `CHANGELOG.md` and version constants in sync.

## Engineering rules

- **Real wiring**: settings must be consumed by runtime services, not just stored;
- **Hot apply first**: runtime config broadcast via `applyRuntimeConfig` to agent-loop/delegate/approval/tools/memory/cron/mcp;
- **Persist capabilities**: vision/context/max output stored and used by budgets/vision/output;
- **Defensive security**: safe ZIP, path traversal protection, process identity checks, write-only secrets, fail-closed approvals;
- **Observability**: Trace, Done summaries, logs, doctor and smoke coverage.

## License

Deapth is licensed under the **Apache License 2.0**: see root `LICENSE` and `NOTICE`; first-party packages declare `Apache-2.0`, third-party components retain their own licenses.

## Docs

```bash
cd docs
npm install
npm run dev -- --host 127.0.0.1 --port 5173
npm run build
```

Pushing `docs/**` to `main` triggers GitHub Actions to build and deploy to GitHub Pages.
