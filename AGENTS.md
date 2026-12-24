# Deapth Agent — Development Contract

Read this before editing. Long form: `docs/development/index.md`; user docs: `docs/guide/`.

Deapth is a local-first self-improve AI agent: one gateway serves three UIs (CLI, Ink TUI,
Electron desktop) over a shared JSON-RPC gateway. It is a pnpm workspace TypeScript
monorepo on the `cordis` kernel, built with `tsdown`.

## Architecture (canonical)

```
vendor/                 cordis core + base deps (loader / schmastry / cosmokit / include / ink)
packages/
  boot/app-boot         config load, service wiring, kernel wiring
  core/agent-loop       multi-step loop, tool execution, compaction, subagents
  core/memory           layered memory, index, ontology
  core/skills           skill catalog, market providers, safe ZIP install
  core/compaction       context compaction
  core/delegate         subagent delegation
  core/approval         approval gate, dangerous-command detection, guardian
  core/tools            tool registry, parallelism, timeouts, truncation
  core/cron             scheduler, execution audit, outputs
  core/system-prompt    prompt assembly (persona / skills / memory / lessons)
  gateway/gateway       JSON-RPC gateway, sessions, streaming events
  llm/...               model adapters
  execution/...         shell / sandbox / subprocess
  tools/builtin-tools   built-in tools
  web/web               web search / fetch provider registry
  channels/...          channel adapters (feishu, …)
  persistence/...       session persistence (JSONL) + query
  acp/...               Agent Client Protocol
  workflow/...          workflow orchestration
  shared/               cross-cutting helpers (logging, i18n, theme, contracts)
apps/
  deapth-cli            CLI (bin/deapth.mjs → lib/types/index.js)
  deapth-tui            Ink TUI (bin/deapth-tui.mjs → lib/entry.js)
  deapth-gui            Electron + React desktop
plugins/                bundled plugins (web, browser, image_gen, computer-use, feishu, …)
scripts/                installers, local desktop build, logo build, gateway launcher
testings/               smoke tests, audits, benchmarks, helpers, baselines
skills/                 bundled skills
docs/                   VitePress docs (en + zh)
```

One gateway per profile serves CLI/TUI/desktop; sessions, skills, memory, config and
plugins are shared across them.

## Build & test

```bash
pnpm install
pnpm build          # generate-logo + tsc -b + tsdown + ink build
pnpm test           # acceptance (build + contract check + audits + smokes + gui)
pnpm smoke          # all smoke-*.mjs
pnpm audit:gate     # privacy / prompts / tool-contract / cleanup audits
pnpm dev            # tsx watch apps/deapth-cli/src/bin.ts
pnpm gui:build
pnpm gui:smoke
```

`pnpm build` regenerates `lib/` and `dist/`. `lib/` is build output and is gitignored —
never hand-edit compiled files.

## Engineering rules

- **Real wiring** — a setting must be consumed by its runtime service, not just stored.
- **Hot apply first** — runtime config changes broadcast via `applyRuntimeConfig` to
  agent-loop / delegate / approval / tools / memory / cron / mcp.
- **Persist capabilities** — model capabilities (vision / context / max output) are stored
  and actually used by budgets, vision tools and output limits.
- **Defensive security** — safe ZIP, path-traversal protection, process-identity checks,
  write-only secrets, fail-closed approvals, output redaction.
- **Observability** — trace, Done summaries, structured logs, `deapth doctor`, smoke coverage.
- **Extend at the edges** — new capability should ship as a CLI command + skill, a
  service-gated tool, or a plugin; keep the core surface narrow.
- **Keep it lean** — no defensive clutter, no dead code without proof, comments keep the
  WHY and drop the WHAT.

## Conventions

- **Comments and code are English.** User-facing Chinese strings live in the i18n layer
  (`packages/core/i18n`, `apps/*/src/i18n`); do not translate `*_zh` labels or locale data.
- **Attribution wording**: when referencing other agent frameworks (Hermes, etc.), write
  "adapted from" / "inspired by". Never "copied", "ported", "translated" or "ripped".
- **No personal information** in code, tests, docs or fixtures (no real paths, names, emails
  or employer/project names). Use neutral placeholders (`alice`, `~/workspace`, `acme`).
- **Versioning**: patch for fixes/small changes, minor for larger changes, avoid major bumps;
  keep `CHANGELOG.md` and the version constants in sync.
- **Add docs with the change** — a new config key or CLI command ships with its docs entry
  (`docs/guide/` or `docs/reference/`).

## Rules that apply everywhere

- **Never hardcode a home path** — use `resolveDeapthHome()` / `DEAPTH_HOME`; never `~/.deapth`
  literals in logic.
- **Secrets live in `<home>/.env` (0600)** — never in `config.yaml`, logs or sessions.
- **Bind the profile explicitly** when code runs outside a turn (boot probes, tickers, RPC
  methods, child spawns); `process.env` and module globals belong to the launch profile.
- **Plugins use only the published plugin API**; core never imports a specific bundled plugin.
- **Contract changes** — gateway method/event names come from
  `packages/shared/src/gateway-contract.generated.ts`; regenerate with
  `node testings/gen-deapth-contract.mjs`, never hand-edit the generated file.
- **Tests** — behaviour contracts against a temp `DEAPTH_HOME`; never write to `~/.deapth/`;
  OS-specific paths use the platform helpers in `packages/core/platform`.

## Routing table

| Area | Covers |
|---|---|
| `packages/core/agent-loop` | turn phases, streaming, compaction, tool dispatch |
| `packages/core/system-prompt` | prompt assembly (persona / skills / memory / lessons) |
| `packages/core/tools` · `packages/tools/*` | tool registry, builtin tools, output budgets |
| `packages/gateway/gateway` | JSON-RPC method surface, events, WS + stdio transport |
| `packages/core/memory` | MEMORY.md / USER.md, memory v2, ontology, retrieval |
| `packages/core/approval` | approval gate, dangerous-command detection, guardian |
| `packages/core/cron` | scheduler, catch-up, job store |
| `packages/execution/*` | shell, sandbox (seatbelt / bwrap), subprocess |
| `packages/llm/*` | provider adapters, reasoning, retries |
| `apps/deapth-cli/src/lifecycle.ts` | `deapth install / update / uninstall / migrate` |
| `apps/deapth-cli/src/system-cli.ts` | `deapth setup`, provider/key wizard, status |
| `apps/deapth-gui` | Electron main + React renderer |
| `scripts/install.sh` · `install.ps1` | macOS/Linux + Windows installers |
| `testings/` | smoke tests, audits, benchmarks (run after `pnpm build`) |

See `docs/development/index.md` for the full build/test workflow and license
(Apache-2.0, see root `LICENSE` / `NOTICE`).
