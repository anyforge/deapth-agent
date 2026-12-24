# Introduction

> **The more human craft you put in, the more intelligence you get.** Deapth turns models, skills, tools, rules, memory and workflows into reusable, auditable engineering assets.

Deapth Agent is a local-first, self-improving AI agent written in TypeScript. It borrows proven product structure from mature agent frameworks (Hermes, DeepSeek Harness, Claude Code, Codex) while keeping its own implementation, interface, protocol and extension mechanism.

## Design principles

1. **One kernel, multiple entry points** — Agent Loop, Tools, Memory, Skills, MCP, Cron and Gateway are independent of UI. CLI, TUI and Desktop are clients sharing the same gateway and session data.
2. **Local-first, config is truth** — Configuration lives in `~/.deapth/config.yaml`; sessions, skills, memory, MCP, plugins and logs live under `~/.deapth`. No cloud-hosted dependency.
3. **Extension first** — Skills are Markdown files; MCP is standard protocol; plugins are plain Node ESM directories; providers are OpenAI-compatible adapters.
4. **Real wiring** — Workbench controls actually feed runtime logic: compaction, vision analysis, budgets, approvals, timeouts, retries and tool concurrency.
5. **Control and observability** — Approval gates, secret isolation, tool toggles, Trace, Done summaries and diagnostics are first-class features.

## Architecture

```
┌────────────────────┐  ┌────────────┐  ┌────────────────────┐
│   Deapth CLI / TUI   │  │  Gateway   │  │ Deapth Desktop GUI   │
│  (stdio client)    │◄─┤ WebSocket  ├─►│ (Electron + React) │
└────────────────────┘  │ JSON-RPC   │  └────────────────────┘
                        └─────┬──────┘
                              │
                 ┌────────────▼─────────────┐
                 │      Deapth Gateway        │
                 │  - Session / Agent Loop  │
                 │  - Tools / Approvals     │
                 │  - Memory / Skills       │
                 │  - MCP / Plugins / Cron  │
                 └────────────┬─────────────┘
                              │
          ┌───────────────────┼───────────────────┐
          ▼                   ▼                   ▼
   OpenAI-compatible    MCP servers (stdio/HTTP)  Local files / shell
   model endpoints                                ~/.deapth profiles
```

## Main modules

- **Agent Loop**: multi-step model calls, tool execution, parallel tools, retry/backoff, auto-recovery cycles, subagents, compaction.
- **Provider / Model**: any OpenAI-compatible endpoint; multi-provider config; capability detection (vision, context, max output) and persistence.
- **Tools**: files, shell, web search/fetch, browser/Computer Use (optional), image/video/audio, skill/memory/delegation/cron tools.
- **Memory**: `memory` / `user` / `transient` layers with search, cleanup, archiving and lifecycle.
- **Skills**: `SKILL.md` + supporting folders (`references`, `templates`, `scripts`, `assets`), categories, ZIP upload and market install.
- **MCP**: standard MCP servers, local stdio or remote HTTP/SSE with OAuth/header/key auth.
- **Plugins**: gateway plugins and UI plugins; local dirs, ZIP upload and online search/install.
- **Cron**: scheduled jobs with execution records, skills/toolsets/model pinning and catch-up.
- **Gateway**: `deapth-gateway-v1` JSON-RPC over WebSocket/stdio shared by Desktop and TUI.
- **Desktop GUI**: Electron + React with Workbench settings, Trace, preview, voice, themes, glass effect and chat background.

## Typical use cases

- Local code, docs, research and automation tasks;
- Private/intranet model endpoints;
- Auditable, extensible personal or team agent setups;
- Mixed CLI/TUI/Desktop workflows sharing context.

Next: [Installation](/guide/installation) · [Quickstart](/guide/quickstart) · [Configuration](/guide/configuration).
