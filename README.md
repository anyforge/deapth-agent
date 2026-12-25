<p align="center">
  <img src="assets/logo.svg" alt="Deapth" width="96" />
</p>

<h1 align="center">Deapth</h1>

<p align="center"><b>The more human craft you put in, the more intelligence you get.</b><br/><b>有多少人工，就有多少智能</b></p>

<p align="center">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" /></a>
  <a href="https://github.com/AnyForge/deapth-agent/releases"><img alt="Release" src="https://img.shields.io/github/v/release/AnyForge/deapth-agent" /></a>
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A524-brightgreen.svg" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178c6.svg" />
  <a href="https://anyforge.github.io/deapth-agent/"><img alt="Docs" src="https://img.shields.io/badge/docs-VitePress-8b7cf6.svg" /></a>
</p>

Deapth is a **local-first self-improve AI agent** built with TypeScript on the cordis kernel. One gateway powers three interfaces — **CLI**, **TUI**, and **Deapth Desktop (Electron + React)** — sharing the same sessions, configuration, skills, memory and plugins. Everything stays on your machine (`~/.deapth`).

> **Slogan — 有多少人工，就有多少智能 / The more human craft you put in, the more intelligence you get.**  
> Deapth treats intelligence as an engineering output: the more explicit models, skills, tools, rules, memory and workflows you author, the more capable and reliable your agent becomes.

## Demo

Mock-recorded with a local stub model (no real model calls): TUI on the left, Deapth Desktop on the right.

| TUI | Deapth Desktop |
| --- | --- |
| ![TUI demo](assets/demo/tui.gif) | ![Deapth Desktop demo](assets/demo/gui.gif) |

## Quick start

One command installs Deapth (bundled Node.js + pnpm, the global `deapth` command, and Deapth Desktop). Only `git` and `curl`/`wget` are required — no system Node.js.

```bash
# macOS / Linux / WSL — CLI + TUI + local Deapth Desktop
curl -fsSL https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.sh | sh -s -- --include-desktop

# China mirrors (npmmirror: npm / Node / Electron / electron-builder binaries)
curl -fsSL https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.sh | sh -s -- --include-desktop --cn
```

```powershell
# Windows (PowerShell)
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.ps1))) -IncludeDesktop

# China mirrors
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.ps1))) -IncludeDesktop -Mirror cn
```

Then, in a new terminal:

```bash
deapth setup                                 # pick a provider (DeepSeek / OpenAI / OpenRouter / …) and store your API key
deapth                                       # interactive TUI
deapth run "summarize this repository"       # one-shot run
deapth gui                                   # open Deapth Desktop
```

The API key is written to `~/.deapth/.env` with mode `0600` and is never echoed back. You can also configure providers and keys visually in Desktop → **Workbench → Models & Providers / Secrets & Env**.

> Prefer installing from a local checkout, or building from source yourself? See [Installation](#installation) below.

## Highlights

| Area | What you get |
| --- | --- |
| **Models & providers** | Any OpenAI-compatible endpoint, **native Anthropic (Messages API) and Google Gemini adapters** (`api_mode: auto` detects direct keys; LiteLLM-style gateways stay on chat completions), multiple providers/models, auto model detection (`/models` + models.dev catalog), persisted vision/context/max-output capabilities, per-vendor reasoning effort `off…max` (DeepSeek, OpenAI, OpenRouter, Claude, Gemini, Groq, Ollama, Kimi, GLM, MiniMax), vision/video analysis, TTS/STT |
| **Interfaces** | `deapth` CLI, Ink TUI, Deapth Desktop GUI with Workbench settings, Trace, preview, voice, themes and glass effect |
| **Skills** | Markdown `SKILL.md` directories with categories, scripts/references, ZIP upload (single / flat multi / category layout), online market search, custom sources, atomic dedupe |
| **MCP** | Standard MCP servers over stdio or HTTP/SSE, OAuth/header/key auth, paste JSON to create, probes, timeouts/retries, test/enable/delete cards |
| **Plugins** | Gateway & UI plugins, ZIP upload, online search/install, plugin development API (tools, web providers, model adapters, approval policies…) |
| **Memory** | `memory` / `user` / `transient` layers, search, edit cards, TTL/archiving, layered injection |
| **Automation** | Cron jobs with rich form, execution audit, output viewing/copy, catch-up; subagent delegation; background tasks; self-improvement |
| **Context** | Workspaces & Profiles (with per-profile skills/MCP/plugins/persona), compaction, Done summaries, Trace, session persistence |
| **Security** | Approval modes (`manual` / `smart` / `off`), centralized Secrets & Env (write-only), tool toggles, path sandbox, audit logs |
| **Desktop gateway lifecycle** | Health-probed single gateway per profile, stale/old gateway takeover, version handshake, crash respawn, remote gateways with probe, manual restart |

## Installation

Pick **one** of the three ways:

| Way | Best for | What happens |
| --- | --- | --- |
| [One-click installer](#1-one-click-installer) | most users | clones Deapth into `~/.deapth/app`, bundles Node.js + pnpm, builds, publishes `deapth` |
| [Install from a local checkout](#2-install-from-a-local-checkout) | you already cloned/copied the repo | uses **your** checkout as the source, same bundled runtime + global command |
| [Build from source](#3-build-from-source-development) | development | Node.js ≥ 24 + pnpm 11, run straight from the checkout |

### 1. One-click installer

The installer is **self-contained**: it downloads a private **bundled Node.js v26.12.1** and private **pnpm 11.28.5** into `~/.deapth/runtime/`, clones/updates Deapth into `~/.deapth/app`, builds it, publishes the global `deapth` command, and installs the optional `cua-driver` for Computer Use.

```bash
curl -fsSL https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.sh | sh -s -- --include-desktop
curl -fsSL https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.sh | sh -s -- --include-desktop --cn
```

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.ps1))) -IncludeDesktop
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.ps1))) -IncludeDesktop -Mirror cn
```

The installer is **interactive in a terminal**: ASCII banner → questions for install location, mirror (Auto / China / Global), local Desktop build `[Y/n]`, cua-driver `[Y/n]`, and provider setup `[Y/n]` (opens `deapth setup` with DeepSeek / OpenAI / OpenRouter / SiliconFlow / Groq / custom presets and stores the API key in `.env` 0600) → plan summary → numbered progress steps with spinner, timing, log (`~/.deapth/logs/install.log`) and final summary.

Useful flags: `--yes/-y` / `-Yes` (accept defaults), `--non-interactive` / `-NonInteractive` (CI), `--no-setup` / `-NoSetup`, `--skip-computer-use` / `-SkipComputerUse`, `--no-desktop` / `-NoDesktop`, `--home DIR` / `-HomeDir DIR`, `--node-version VER`, `--verbose` / `-VerboseLog`.

### 2. Install from a local checkout

Already cloned (or copied) the repository? Run the installer from inside the checkout — it uses **that directory as the source** (no second clone) and still sets up the bundled runtime, the global command and the optional desktop app:

```bash
git clone https://github.com/AnyForge/deapth-agent.git
cd deapth-agent

# macOS / Linux
sh scripts/install.sh --include-desktop
sh scripts/install.sh --include-desktop --cn     # China mirrors
```

```powershell
# Windows (PowerShell)
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -IncludeDesktop
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -IncludeDesktop -Mirror cn
```

This downloads the bundled Node.js + pnpm into `~/.deapth/runtime`, runs `pnpm install` + `pnpm build` in the checkout, runs `deapth install` to publish `~/.deapth/bin/deapth` (symlinked to `~/.local/bin/deapth`; Windows `%USERPROFILE%\.deapth\bin\deapth.cmd`), installs the optional cua-driver and, with `--include-desktop`, builds and installs Deapth Desktop. `deapth update` later pulls and rebuilds this same checkout.

### 3. Build from source (development)

Requirements: **Node.js ≥ 24**, **pnpm 11**, Git. Nothing is installed into `~/.deapth/runtime` — you run straight from the checkout.

```bash
git clone https://github.com/AnyForge/deapth-agent.git
cd deapth-agent
pnpm install
pnpm build

# CLI
node apps/deapth-cli/bin/deapth.mjs --help

# TUI
node apps/deapth-tui/bin/deapth-tui.mjs

# Desktop (build + launch Electron)
pnpm gui:dev
```

Optional alias:

```bash
alias deapth="node /path/to/deapth-agent/apps/deapth-cli/bin/deapth.mjs"
```

Runtime data still lives in `~/.deapth`; configure a provider with `deapth setup` (or `node apps/deapth-cli/bin/deapth.mjs setup`).

### Install paths & layout

Global command: `~/.deapth/bin/deapth` (POSIX, symlinked to `~/.local/bin/deapth`) or `%USERPROFILE%\.deapth\bin\deapth.cmd` (Windows); the installer adds it to PATH. The launcher calls the bundled Node directly, so `deapth` works even if system Node is absent.

```text
~/.deapth/                         # DEAPTH_HOME (config, .env, skills/, mcp/, plugins/, memories/, sessions/, cron/, workspace/, logs/)
├── app/                         # Deapth git checkout (updated by deapth update / installer)
├── runtime/
│   ├── node/                    # bundled Node.js v26.12.1 (bin/node or node.exe)
│   ├── pnpm/                    # private pnpm 11.28.5
│   ├── bin/pnpm(.cmd)           # wrapper using bundled Node
│   ├── cua-driver/              # optional cua-driver binary (Computer Use)
│   └── manifest.json            # installed versions/paths
├── bin/                         # global commands: deapth, deapth.cmd, cua-driver, deapth-desktop(.cmd)
└── desktop-installed.json       # written after local Desktop build
```

### Local self-build Deapth Desktop

```bash
# macOS / Linux
sh scripts/build-desktop.sh [--cn] [--package]
# Windows
powershell -ExecutionPolicy Bypass -File .\scripts\build-desktop.ps1 [-Mirror cn] [-Package]
# or via CLI
deapth install --desktop --cn
deapth update            # auto-rebuilds desktop if installed (~/.deapth/desktop-installed.json)
```

Install locations: macOS `~/Applications/Deapth.app` (+ `~/.deapth/bin/deapth-desktop`); Linux `~/.local/opt/deapth-desktop/` (+ `~/.local/bin/deapth-desktop`); Windows `%LOCALAPPDATA%\Programs\Deapth\` (+ Start Menu shortcut and `~/.deapth/bin/deapth-desktop.cmd`).

### cua-driver (Computer Use)

Installed into `~/.deapth/runtime/cua-driver` and linked as `~/.deapth/bin/cua-driver` (Windows `cua-driver.cmd`) unless `--skip-computer-use` / `-SkipComputerUse` (saved to `runtime/cua-driver-preference.json`). On macOS the signed `CuaDriver.app` is installed + LaunchServices-registered for stable TCC identity. Guided CLI: `deapth computer-use install|status|doctor|permissions status|permissions grant|skip`; Desktop Agents & Tools has a Computer Use card with Install/Repair + Grant permissions. `deapth update` refreshes an installed driver (unless skipped; Windows defers with UAC guidance); enabling `computer_use` when missing triggers a background install. Windows autostart (`computer_use.autostart: true`) is opt-in and registers `cua-driver-serve` via elevated `cua-driver autostart enable` with `schtasks /XML` verification; CLI: `deapth computer-use autostart status|sync|enable|disable`. Restricted networks: `DEAPTH_GITHUB_MIRROR` / `DEAPTH_CUA_DRIVER_URL` or `sh scripts/install-cua-driver.sh` / `powershell -ExecutionPolicy Bypass -File scripts\install-cua-driver.ps1`.

### Mirrors

- `--cn` / `-Mirror cn`: npm `https://registry.npmmirror.com`, Node `https://npmmirror.com/mirrors/node`, Electron `https://npmmirror.com/mirrors/electron/`, electron-builder binaries `https://npmmirror.com/mirrors/electron-builder-binaries/`;
- `--global`: official npm registry + `https://nodejs.org/dist`; default `auto` keeps existing npm/Electron config;
- Override with `DEAPTH_NPM_REGISTRY`, `DEAPTH_NODE_MIRROR`, `DEAPTH_NODE_VERSION`, `ELECTRON_MIRROR`, `ELECTRON_BUILDER_BINARIES_MIRROR`, `DEAPTH_REPO_URL` / `--repo-url`, `DEAPTH_CUA_DRIVER_URL`, `DEAPTH_GITHUB_MIRROR`.

See the [Installation guide](https://anyforge.github.io/deapth-agent/guide/installation) for full details.

## Configuration

Minimal provider config in `~/.deapth/config.yaml` (or just run `deapth setup`):

```yaml
model:
  provider: deepseek
  model: deepseek-chat
  base_url: https://api.deepseek.com/v1
  key_env: DEEPSEEK_API_KEY
```

Put the key in `~/.deapth/.env` (created `0600`, write-only in UI):

```bash
DEEPSEEK_API_KEY=sk-...
```

```bash
deapth run "summarize this repository"   # one-shot run
deapth                                   # interactive TUI
deapth gui                               # launch Deapth Desktop (installed app)
```

Or configure visually in Desktop → **Workbench → Models & Providers** / **Secrets & Env**.

> LLM connection settings (base_url / key / temperature …) are read at gateway startup — after changing them in Workbench, use the **Restart required** banner or **Gateways → Restart gateway**. Most other settings apply immediately. Details: [Configuration](https://anyforge.github.io/deapth-agent/guide/configuration).

## Common commands

| Command | What it does |
| --- | --- |
| `deapth` | interactive TUI (spawns/reuses the local gateway) |
| `deapth run "<prompt>"` | one-shot run |
| `deapth gui` | open the installed Deapth Desktop |
| `deapth setup` | provider + API key wizard |
| `deapth config show` / `deapth config validate` | inspect / validate effective config |
| `deapth doctor [--json]` | environment & health check |
| `deapth update [--cn] [--no-desktop]` | `git pull` + install + build; auto-rebuilds Desktop if installed |
| `deapth gateway status` | local gateway status |
| `deapth computer-use status` | Computer Use driver status |

## Desktop Workbench

Gear icon opens a draggable/resizable Workbench with:

- **Appearance** — themes, accent colors, density, glass effect, chat background image opacity;
- **Models & Providers** — CRUD providers, parameter editor, connection test, model detection, capability persistence;
- **Secrets & Env** — centralized `.env`/env manager with Edit and Delete;
- **Agents & Tools** — runtime limits/retries/timeouts, delegation config, approvals & tool toggles;
- **Voice** — local speech CLI or OpenAI/Groq/SiliconFlow/DashScope presets, status checks, Test TTS;
- **Skills** — ZIP upload, built-in/custom market sources, grouped search, install with category, card grid;
- **MCP Servers** — timeout/retry config, paste-JSON import, instance cards with Test/Enable/Delete;
- **Plugins** — config, ZIP upload, online GitHub search, installed cards + UI plugin preview;
- **Memory / Cron / Workspaces / Profiles / Gateways / About & Diagnostics** — full management UIs, including **Check updates / Update now**.

## Documentation

Comprehensive bilingual docs live at **https://anyforge.github.io/deapth-agent/** (Chinese: `/zh/`), source in [`docs/`](docs/) (VitePress):

```bash
cd docs && npm install && npm run dev
```

Pushing `docs/**` to `main` triggers `.github/workflows/docs.yml` to deploy to GitHub Pages automatically.

- [Installation](https://anyforge.github.io/deapth-agent/guide/installation) · [Quickstart](https://anyforge.github.io/deapth-agent/guide/quickstart) · [Configuration](https://anyforge.github.io/deapth-agent/guide/configuration)
- [Models & Providers](https://anyforge.github.io/deapth-agent/guide/models) · [CLI](https://anyforge.github.io/deapth-agent/cli/) · [Deapth Desktop](https://anyforge.github.io/deapth-agent/gui/)
- [Skills](https://anyforge.github.io/deapth-agent/skills/) · [MCP](https://anyforge.github.io/deapth-agent/mcp/) · [Plugins](https://anyforge.github.io/deapth-agent/plugins/)
- 中文文档：[docs/zh](https://anyforge.github.io/deapth-agent/zh/)

## Repository layout

```
vendor/                 cordis kernel and vendored runtime dependencies
packages/               core services:
  boot/app-boot           config loading + service wiring
  core/agent-loop         agent loop, compaction, subagents
  core/memory             layered memory + ontology
  core/skills             skill catalog + market providers
  core/approval           approval gate + guardian
  core/tools              tools registry, parallel execution, timeouts
  core/cron               scheduling + execution audit
  gateway/gateway         gateway RPC + session streaming
  llm/...                 model adapters
  tools/builtin-tools     file/shell/web/media/skill/memory tools
apps/
  deapth-cli                CLI
  deapth-tui                Ink TUI
  deapth-gui                Electron + React Desktop
docs/                     VitePress documentation site (zh/en, GitHub Pages)
scripts/                  installers, local desktop build, logo generation, gateway launcher
testings/                 smoke tests, audits, benchmarks, test helpers
```

## Security

- Approval gate with `manual` / `smart` / `off`, timeout, cron unattended policy and denial breaker;
- Secrets stored in profile `.env` (`0600`), never echoed in bulk, values loaded only for explicit Edit;
- `skills.write_approval` gates `skill_manage` writes; ZIP uploads validated against traversal/size/duplicates;
- Gateway process takeover verifies process identity before stopping a stale process;
- Logs and diagnostics redact sensitive fields; approval events and tool calls are auditable.

## License

Deapth is licensed under the **Apache License, Version 2.0**. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

Third-party components retain their own licenses (for example, vendored cordis runtime components under `vendor/` are MIT licensed).

## References

Deapth's product structure and engineering practices draw on lessons from mature open-source agent projects, especially:

- **Hermes Agent** — https://github.com/NousResearch/hermes-agent
- **DeepSeek Harness (DSH)** — https://github.com/deepseek-ai/deepseek-harness

Deapth is an independent implementation and is not affiliated with or endorsed by the Hermes or DeepSeek Harness projects. Their licenses and notices remain their own.
