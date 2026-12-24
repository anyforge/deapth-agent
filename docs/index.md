---
layout: home
title: Deapth Agent
titleTemplate: Local-first self-improve AI agent

hero:
  name: Deapth Agent
  text: Local-first self-improve AI agent
  tagline: The more human craft you put in, the more intelligence you get — an open-source agent kernel for real workflows. One gateway, three interfaces (CLI, TUI, Desktop); models, skills, MCP, plugins, memory and cron are all configurable, extensible and auditable.
  image:
    src: /logo.svg
    alt: Deapth Agent
  actions:
    - theme: brand
      text: Quickstart
      link: /guide/quickstart
    - theme: alt
      text: Introduction
      link: /guide/introduction
    - theme: alt
      text: Desktop Guide
      link: /gui/
    - theme: alt
      text: GitHub
      link: https://github.com/AnyForge/deapth-agent

features:
  - icon: 🎙️
    title: Voice & multimodal
    details: Local whisper/say/espeak or OpenAI/Groq/SiliconFlow/DashScope speech endpoints; image/video analysis, TTS tool, composer voice recording and transcription.
  - icon: 🌌
    title: Desktop experience & visual tuning
    details: Four themes + accents, font sizes/density, glassmorphism effect, chat background image with opacity, draggable/resizable Workbench, Trace and preview pane.
  - icon: 🔄
    title: Reliable Desktop–Gateway lifecycle
    details: One gateway per profile, real handshake probes, stale/old gateway takeover, version handshake, crash respawn, remote gateway probing and manual restart.
  - icon: 🧠
    title: One kernel, three interfaces
    details: CLI for scripts and automation, TUI for terminal workflows, Deapth Desktop for native desktop UX. All share the same gateway, sessions, config, skills and memory.
  - icon: 🔌
    title: Bring your own models and providers
    details: Any OpenAI-compatible endpoint, multiple providers/models, automatic vision/context/max-output capability detection, reasoning effort from off to max.
  - icon: 🛠️
    title: Skills · MCP · Plugins
    details: Categorized skills with ZIP upload and online market search; MCP with stdio/HTTP/OAuth and JSON paste import; plugins can extend tools, model providers, web providers and more.
  - icon: 🧩
    title: Context that lasts
    details: Layered memory (memory / user / transient), context compaction, workspace and profile isolation, subagent delegation, Done summaries and full trace.
  - icon: ⏰
    title: Automation and scheduling
    details: Cron with cron expressions and rich job forms, skill/toolset/model pinning, catch-up, execution audit records and viewable output.
  - icon: 🛡️
    title: Safe and controllable
    details: Approval gate (manual / smart / off), write-only secrets, centralized Secrets & Env management, workspace/project isolation, per-tool toggles and audit logs.
---

<div class="slogan-banner">
  <div class="slogan-main">有多少人工，就有多少智能</div>
  <div class="slogan-sub">The more human craft you put in, the more intelligence you get.</div>
</div>

## Demo

<p>
  <img src="/demo/tui.gif" alt="Deapth TUI demo" width="49%" />
  <img src="/demo/gui.gif" alt="Deapth Desktop demo" width="49%" />
</p>

Mock-recorded with a local stub model — no real model calls. Left: TUI; right: Deapth Desktop.

## Philosophy: the more human craft, the more intelligence

We do not believe in a magic "one-click super intelligence" button. A dependable agent is built from the **human craft** you put in: how models and credentials are configured, how rules are written, how skills are distilled, how tools and MCP are integrated, how memory is layered, where approval boundaries sit, and how scheduled jobs are orchestrated. Deapth turns that craft into reusable, auditable, evolving engineering assets — the clearer the input, the more reliable the agent.

That is our tagline: **the more human craft you put in, the more intelligence you get.**

## Why Deapth Agent?

Deapth Agent is a **local-first, self-improving** agent runtime: config, sessions, skills, memory and runtime data stay on your machine (default `~/.deapth`). It is not a thin chat wrapper — it is a complete engineering foundation for agents:

- **Unified gateway protocol**: `deapth-gateway-v1` JSON-RPC over WebSocket/stdio; Desktop, TUI, CLI and remote clients can share one gateway;
- **Persisted model capabilities**: detected vision, context window and max output are written to config and actually used by vision tools, compaction and budgets;
- **Extensible**: skills are Markdown directories, MCP follows the standard protocol, plugins are plain Node ESM modules;
- **Operable**: runtime status, Trace, diagnostics, doctor, logs and cron execution records are built in.

Start with [Installation](/guide/installation) or jump to [Quickstart](/guide/quickstart).

## Documentation map

| Goal | Start here |
| --- | --- |
| Install and run | [Installation](/guide/installation) · [Quickstart](/guide/quickstart) |
| Configure models & keys | [Models & Providers](/guide/models) · [Secrets & Env](/gui/#secrets-env) |
| Learn CLI / TUI / GUI | [CLI](/cli/) · [TUI](/tui/) · [Deapth Desktop](/gui/) |
| Extend the agent | [Skills](/skills/) · [MCP](/mcp/) · [Plugins](/plugins/) · [Plugin Development](/plugins/development) |
| Automate | [Cron](/cron/) · [Workflow Recipes](/guide/workflows) |
| Isolation & control | [Workspaces & Profiles](/guide/workspaces-profiles) · [Security](/guide/security) |
| Deep reference | [config.yaml](/reference/config) · [Tools & Toolsets](/reference/tools) · [Gateway RPC](/reference/rpc) |
| Contribute | [Architecture & Development](/development/) · [FAQ](/faq) |

## Capabilities at a glance

| Area | Features |
| --- | --- |
| Models | OpenAI-compatible, multiple providers/models, capability detection, reasoning effort, vision/video analysis, TTS/STT |
| Interfaces | CLI one-shot/interactive, TUI (Ink), Electron Desktop, JSON-RPC gateway, remote gateways |
| Extensions | Skills (local/ZIP/market), MCP (stdio/HTTP/OAuth), Plugins (gateway/UI) |
| Automation | Cron jobs, subagent delegation, background tasks, self-improvement |
| Context | Layered memory, compaction, workspaces/profiles, session export/resume, Trace |
| Security | Approval modes, Secrets & Env, tool toggles, OS privacy shortcuts, audit and redaction |
