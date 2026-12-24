# Installation

Deapth Agent is currently distributed as **source** (`@deapth/*` packages are not published to public npm). The desktop runtime ships with the desktop build.

## Requirements

| Component | Requirement |
| --- | --- |
| Node.js | ≥ 24 (`engines.node`) |
| pnpm | 11.x (recommended) |
| OS | macOS / Linux / Windows (desktop prioritized for macOS/Linux) |
| Git | for cloning and plugin/skill installs |

## One-click install (macOS / Linux / Windows)

Official installers are `scripts/install.sh` (macOS / Linux / WSL) and `scripts/install.ps1` (Windows). They are **self-contained**: no system Node.js or pnpm is required (only git + curl/wget on POSIX, git on Windows).

1. Download a private **Node.js v26.12.1** into `~/.deapth/runtime/node` (checksum-verified; `--cn` uses the npmmirror Node mirror);
2. Install a private **pnpm 11.28.5** into `~/.deapth/runtime/pnpm` with a wrapper at `~/.deapth/runtime/bin/pnpm`;
3. Clone or update `https://github.com/AnyForge/deapth-agent.git` into `~/.deapth/app`;
4. Build Deapth with the bundled Node/pnpm (`pnpm install` + `pnpm build`) and run `deapth install`;
5. Publish the global command `~/.deapth/bin/deapth` (POSIX also symlinked as `~/.local/bin/deapth`; Windows `%USERPROFILE%\.deapth\bin\deapth.cmd`) and add it to PATH;
6. Install optional **cua-driver** into `~/.deapth/runtime/cua-driver` + `~/.deapth/bin/cua-driver` (skip with `--skip-computer-use` / `-SkipComputerUse`);
7. With `--include-desktop` / `-IncludeDesktop`, also build and install Deapth Desktop locally (no Developer ID needed);
8. Write `~/.deapth/runtime/manifest.json` with installed runtime paths/versions.

### Interactive installer (recommended)

Run in a terminal (works with `curl … | sh` because prompts read from `/dev/tty`). The wizard shows an ASCII banner and asks:

1. **Install location** (`DEAPTH_HOME`, default `~/.deapth`);
2. **Download mirrors** — 1) Auto (keep existing, Node from nodejs.org) 2) China (npmmirror for npm/Node/Electron/electron-builder) 3) Global;
3. **Build Deapth Desktop locally now?** `[Y/n]` on macOS/Linux-with-display, `[y/N]` on headless Linux (no Developer ID/signing cert needed);
4. **Install optional cua-driver (Computer Use)?** `[Y/n]`;
5. **Configure model provider & API key now?** `[Y/n]` — runs `deapth setup` at the end (DeepSeek / OpenAI / OpenRouter / SiliconFlow / Groq / custom; API key written to `~/.deapth/.env` with mode `0600`);
6. A **Plan** summary and `Proceed with installation? [Y/n]`.

Then it runs numbered steps `[1/7] … [7/7]` with live spinners, elapsed times, a saved log at `~/.deapth/logs/install.log`, and a final summary box with next steps. Flags: `--yes/-y` (accept defaults, skips provider wizard), `--non-interactive` (CI), `--no-setup`, `--verbose` (stream build output).

### macOS / Linux / WSL

```bash
# One-click: CLI + TUI + local Deapth Desktop
curl -fsSL https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.sh | sh -s -- --include-desktop

# China mirrors (npm/Node/Electron/electron-builder via npmmirror)
curl -fsSL https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.sh | sh -s -- --include-desktop --cn

# CLI/TUI only, skip computer-use driver
curl -fsSL https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.sh | sh -s -- --no-desktop --skip-computer-use
```

Already cloned the repository? See [Install from a local checkout](#install-from-a-local-checkout) below.

Useful flags: `--home DIR` (DEAPTH_HOME, default `~/.deapth`), `--install-dir DIR` (default `$DEAPTH_HOME/app`), `--node-version 26.12.1`, `--use-system-node` (fallback when offline; requires system Node ≥ 24), `--skip-computer-use`, `--no-path`, `--no-pull`, `--repo-url URL`.

### Windows (PowerShell)

```powershell
# One-click: CLI + TUI + local Deapth Desktop
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.ps1))) -IncludeDesktop

# China mirrors
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.ps1))) -IncludeDesktop -Mirror cn
```

Already cloned the repository? See [Install from a local checkout](#install-from-a-local-checkout) below.

PowerShell flags: `-HomeDir DIR`, `-InstallDir DIR`, `-NodeVersion 26.12.1`, `-UseSystemNode`, `-SkipComputerUse`, `-NoPath`, `-NoPull`, `-RepoUrl URL`.

### Install paths & layout

| Item | POSIX (macOS/Linux) | Windows |
| --- | --- | --- |
| Global command | `~/.deapth/bin/deapth` + symlink `~/.local/bin/deapth` | `%USERPROFILE%\.deapth\bin\deapth.cmd` |
| Launcher target | `<DEAPTH_HOME>/runtime/node/bin/node <source>/apps/deapth-cli/bin/deapth.mjs` | `<DEAPTH_HOME>\runtime\node\node.exe <source>\apps\deapth-cli\bin\deapth.mjs` |
| cua-driver | `~/.deapth/runtime/cua-driver/cua-driver` + `~/.deapth/bin/cua-driver` | `...\runtime\cua-driver\cua-driver.exe` + `bin\cua-driver.cmd` |
| Desktop (optional) | macOS `~/Applications/Deapth.app`, Linux `~/.local/opt/deapth-desktop/` | `%LOCALAPPDATA%\Programs\Deapth\` |

```text
~/.deapth/                          # DEAPTH_HOME
├── app/                          # Deapth git checkout (source; updated by deapth update / installer)
├── runtime/
│   ├── node/                     # bundled Node.js v26.12.1 (bin/node etc. / node.exe)
│   ├── pnpm/                     # private pnpm 11.28.5 package
│   ├── bin/pnpm(.cmd)            # wrapper invoking bundled Node
│   ├── cua-driver/               # optional cua-driver binary
│   ├── cua-driver.json           # cua-driver version/path receipt
│   └── manifest.json             # node/pnpm/cua/deapth versions + installed_at
├── bin/
│   ├── deapth / deapth.cmd           # global CLI launcher (uses bundled Node)
│   ├── cua-driver / .cmd         # computer-use driver wrapper/symlink
│   └── deapth-desktop / .cmd       # optional local desktop launcher
├── desktop-installed.json        # written after scripts/build-desktop.*
├── config.yaml                   # configuration
├── .env                          # secrets (0600)
├── skills/  mcp/  plugins/  memories/  sessions/  cron/  workspace/  profiles/  states/  logs/  gateway/
```

The global launcher embeds the absolute bundled Node path, so `deapth` keeps working even if system Node.js is removed or upgraded. Windows adds `%USERPROFILE%\.deapth\bin` to the user PATH; POSIX appends a guarded `~/.local/bin:~/.deapth/bin` PATH line to the login shell rc (zsh/bash/fish).

### Mirrors (China / global / corporate)

| Mode | Behavior |
| --- | --- |
| `--cn` / `-Mirror cn` | npm `https://registry.npmmirror.com`; Node `https://npmmirror.com/mirrors/node`; Electron `https://npmmirror.com/mirrors/electron/`; electron-builder binaries `https://npmmirror.com/mirrors/electron-builder-binaries/` |
| `--global` / `-Mirror global` | npm `https://registry.npmjs.org` + Node `https://nodejs.org/dist` |
| `auto` (default) | Keep your existing npm/Electron settings; Node from `nodejs.org` |

Environment overrides: `DEAPTH_NPM_REGISTRY`, `DEAPTH_NODE_MIRROR`, `DEAPTH_NODE_VERSION`, `DEAPTH_PNPM_VERSION`, `ELECTRON_MIRROR`, `ELECTRON_BUILDER_BINARIES_MIRROR`, `DEAPTH_REPO_URL` (Git mirror/proxy), `DEAPTH_GITHUB_MIRROR` (prefix for GitHub releases) and `DEAPTH_CUA_DRIVER_URL` (direct cua-driver asset URL).

### cua-driver (Computer Use)

The installer installs cua-driver by default (best-effort): it downloads the pinned release for your OS/CPU into `~/.deapth/runtime/cua-driver` and exposes `~/.deapth/bin/cua-driver`. On macOS the signed `CuaDriver.app` bundle is installed and registered with LaunchServices so TCC permissions belong to `com.trycua.driver`. Use `--skip-computer-use` / `-SkipComputerUse` to opt out (saved to `runtime/cua-driver-preference.json`; `deapth update` will not auto-refresh skipped installs).

Guided management (Hermes-style):

```bash
deapth computer-use install [--upgrade] [--cn] [--url URL]   # install/repair pinned cua-driver
deapth computer-use status [--json]                          # path/version/readiness + guidance
deapth computer-use doctor [--json]                          # cua-driver health_report matrix
deapth computer-use permissions status [--json]              # macOS Accessibility + Screen Recording
deapth computer-use permissions grant                        # LaunchServices grant (macOS)
deapth computer-use skip                                     # remember skip preference
```

`deapth update` refreshes an already-installed cua-driver (unless skipped; on macOS/Linux; Windows defers with UAC guidance); enabling the `computer_use` toolset when cua-driver is missing triggers a background install; Desktop **Agents & Tools** includes a Computer Use card with status, Install/Repair, and macOS **Grant permissions** buttons.

**Windows autostart (UIAccess / `cua-driver-serve` logon task)** — aligned with Hermes:
- `computer_use.autostart` defaults to **false** (on-demand: driver starts per session; install/enable registers no Scheduled Task and a missing task is not a repair condition);
- Set it to `true` only when needed (e.g. driving Windows over SSH / Session 0) and run `deapth computer-use autostart enable` in an elevated context; registration runs `cua-driver autostart enable` via `Start-Process -Verb RunAs -Wait -PassThru` with structured `-FilePath/-ArgumentList` (paths with spaces safe) and then verifies `schtasks /Query /TN cua-driver-serve /XML` points at the **current** binary (versioned paths go stale after upgrades);
- `deapth computer-use autostart status | sync | enable | disable`; `autostart sync` is called by install/update hooks and respects the opt-in;
- `deapth update` on Windows defers cua-driver refresh and prints `Run deapth computer-use install --upgrade in an interactive terminal` (re-registration needs UAC);
- cua-driver may spawn a UIAccess worker (`cua-driver-uia.exe`); Windows/SmartScreen may prompt on first run.

Manual retry:

```bash
sh scripts/install-cua-driver.sh [--version 0.52.0] [--url URL] [--force]
powershell -ExecutionPolicy Bypass -File .\scripts\install-cua-driver.ps1 [-Version 0.52.0] [-Url URL] [-Force]
```

For restricted networks point `DEAPTH_GITHUB_MIRROR` at a GitHub proxy prefix or set `DEAPTH_CUA_DRIVER_URL` to a reachable release asset. After installing, grant OS permissions (macOS Accessibility / Screen Recording; Windows UIAccess if required) before using `computer_use`.

## Local self-build Deapth Desktop

```bash
# macOS / Linux
sh scripts/build-desktop.sh            # local unpacked install (unsigned, no Developer ID)
sh scripts/build-desktop.sh --cn       # China mirrors
sh scripts/build-desktop.sh --package  # build dmg/zip (macOS) or AppImage (Linux)
```

```powershell
# Windows PowerShell
powershell -ExecutionPolicy Bypass -File .\scripts\build-desktop.ps1
powershell -ExecutionPolicy Bypass -File .\scripts\build-desktop.ps1 -Mirror cn
powershell -ExecutionPolicy Bypass -File .\scripts\build-desktop.ps1 -Package   # NSIS installer
```

Or via the CLI:

```bash
deapth install --desktop --cn   # install runtime layout + local desktop
deapth update                   # updates checkout and rebuilds desktop if ~/.deapth/desktop-installed.json exists
deapth update --no-desktop      # skip desktop rebuild
```

| OS | Local install location | Launcher |
| --- | --- | --- |
| macOS | `~/Applications/Deapth.app` (ad-hoc signed, quarantine cleared) | `~/.deapth/bin/deapth-desktop` |
| Linux | `~/.local/opt/deapth-desktop/` + `.desktop` entry | `~/.local/bin/deapth-desktop` |
| Windows | `%LOCALAPPDATA%\Programs\Deapth\` + Start Menu shortcut | `~/.deapth/bin/deapth-desktop.cmd` |

> Locally built apps do not require an Apple Developer ID or Windows code-signing certificate. macOS local builds are ad-hoc signed for TCC stability; `--package` / `-Package` creates unsigned installers that require Developer ID/notarization (macOS) or Authenticode signing (Windows) before public distribution. See [Upgrade, Migration & Uninstall](/guide/upgrade-uninstall) for third-party dependency guidance.

## Install from a local checkout

Already cloned (or copied) the repository? Run the installer from inside the checkout — it uses that directory as the source (no second clone) and still sets up the bundled runtime, the global command and the optional desktop app:

```bash
cd deapth-agent                      # your checkout

# macOS / Linux
sh scripts/install.sh --include-desktop
sh scripts/install.sh --include-desktop --cn
```

```powershell
# Windows (PowerShell)
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -IncludeDesktop
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -IncludeDesktop -Mirror cn
```

The installer downloads the bundled Node.js + pnpm into `~/.deapth/runtime`, runs `pnpm install` + `pnpm build` inside the checkout, runs `deapth install` to publish `~/.deapth/bin/deapth` (symlink `~/.local/bin/deapth`), installs the optional cua-driver and, with `--include-desktop`, builds and installs Deapth Desktop. `deapth update` later runs `git pull` + rebuild in this same checkout.

> If you don't clone yourself, the one-click installer above clones into `~/.deapth/app`.

## Build from source (development)

Requirements: **Node.js ≥ 24**, **pnpm 11**, Git. No installer and nothing in `~/.deapth/runtime` — you run straight from the checkout.

```bash
git clone https://github.com/AnyForge/deapth-agent.git
cd deapth-agent
pnpm install
pnpm build
```

Entry points after build:

```bash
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

## Desktop (Deapth Desktop)

Installed build:

```bash
deapth gui                      # launch the installed Deapth Desktop (from --include-desktop)
deapth install --desktop --cn   # build & install it locally if not done yet
```

From source (development):

```bash
pnpm install
pnpm build
pnpm gui:dev      # builds deapth-gui and runs electron .
pnpm gui:build    # GUI build only
```

Packaging/distribution scripts live in `apps/deapth-gui/scripts/` and `scripts/build-desktop.sh` / `build-desktop.ps1`. The desktop app launches and supervises the local gateway automatically ([Desktop & Gateway](/guide/gateway)).

## First configuration

Configure at least one provider and API key:

```bash
deapth config show
deapth model --list
```

Or use **Workbench → Models & Providers** to add a provider (Base URL / model / key env var) and **Secrets & Env** for the key.

Minimal `~/.deapth/config.yaml`:

```yaml
model:
  provider: deepseek
  model: deepseek-chat
  base_url: https://api.deepseek.com/v1
  key_env: DEEPSEEK_API_KEY
```

`~/.deapth/.env`:

```bash
DEEPSEEK_API_KEY=sk-...
```

> `~/.deapth/.env` is created with `0600`; secret values are never returned in bulk config reads.

## Optional local dependencies

| Dependency | Purpose | Required? |
| --- | --- | --- |
| `whisper` CLI | Local speech-to-text | Optional; use OpenAI-compatible STT in Voice settings |
| `say` (macOS) / `espeak` (Linux) | Local text-to-speech | Optional; macOS has `say` built in |
| `cua-driver` | Computer Use / desktop control | Optional |
| `bun` / `uv` | Some plugin or skill scripts | Depending on usage |

## Upgrade, migration & uninstall

See [Upgrade, Migration & Uninstall](/guide/upgrade-uninstall) for updating, backup/migration, uninstall and local installation guidance for third-party dependencies (whisper / say / espeak / cua-driver / Chrome, etc.).

## Data directory

Default `~/.deapth` (override with `DEAPTH_HOME`):

```
~/.deapth/
├── app/                    # source checkout (updated by installer / deapth update)
├── runtime/node/           # bundled Node.js
├── runtime/pnpm/           # private pnpm + runtime/bin/pnpm wrapper
├── runtime/cua-driver/     # optional cua-driver
├── runtime/manifest.json
├── bin/                    # deapth, deapth.cmd, cua-driver, deapth-desktop(.cmd)
├── config.yaml
├── .env
├── memories/
├── skills/
├── mcp/servers.json
├── plugins/
├── cron/
├── sessions/
├── profiles/
├── workspace/
├── states/
├── gateway/runtime.json
└── logs/
```
