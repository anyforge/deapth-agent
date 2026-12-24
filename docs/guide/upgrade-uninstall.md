# Upgrade, Migration & Uninstall

## Versioning & compatibility

Deapth uses `1.x.y`: large changes bump minor (`1.x.0`), fixes/small changes bump patch. Desktop injects its version as `DEAPTH_APP_VERSION` and validates the gateway:

- after a Desktop update, older running gateways are stopped and replaced;
- an independently updated newer gateway is reused when protocol-compatible; a runtime/desktop version mismatch with no gateway produces a clear error;
- back up `~/.deapth` before upgrading.

## Updating with the installer / CLI

```bash
# from any terminal (re-runs one-click installer and updates checkout)
curl -fsSL https://raw.githubusercontent.com/AnyForge/deapth-agent/main/scripts/install.sh | sh -s -- --include-desktop --cn

# or inside the checkout
deapth update            # git pull + pnpm install/build + config migrate
deapth update --cn       # use China mirrors
deapth update --no-desktop  # skip rebuilding Deapth Desktop
deapth install --desktop  # (re)build & install Deapth Desktop locally
```

When `~/.deapth/desktop-installed.json` exists (written by `scripts/build-desktop.sh` / `build-desktop.ps1`), `deapth update` automatically rebuilds and reinstalls the local Desktop app so the app and gateway stay on the same version. Use `deapth update --no-desktop` to skip this. If a managed cua-driver is installed and not skipped (`runtime/cua-driver-preference.json`), `deapth update` also refreshes it to the pinned version; manage it via `deapth computer-use install --upgrade | status | doctor | permissions status | grant`.

## Desktop Updates panel

Workbench → **About & Diagnostics → Updates → Check updates** reports two independent things:

- the latest GitHub Release compared with the desktop version (plus a link to the release page);
- how many commits the installed source checkout (`~/.deapth/app`) is behind `origin/main` (GitHub compare API against the local `HEAD`).

When either indicates something newer, an **Update now** button appears: it asks for confirmation, opens a terminal window running `deapth update`, quits Deapth Desktop (stopping its gateway), and reopens the app when the rebuild finishes.

## Updating from source

```bash
cd deapth
git pull
pnpm install
pnpm build
pnpm gui:build    # when using Desktop
```

After updating runtime files, restart the gateway (Desktop: Gateways → **Restart gateway**; check with `deapth gateway status`).

## Data migration / backup

Default data root is `~/.deapth` (override with `DEAPTH_HOME`). Installed layout:

```text
~/.deapth/
├── app/                 # source checkout
├── runtime/node/        # bundled Node.js v26.12.1
├── runtime/pnpm/        # private pnpm + runtime/bin/pnpm wrapper
├── runtime/cua-driver/  # optional cua-driver binary
├── runtime/manifest.json
├── bin/                 # deapth, deapth.cmd, cua-driver, deapth-desktop(.cmd)
├── config.yaml / .env / skills/ / mcp/ / plugins/ / memories/ / sessions/ / cron/ / workspace/ / profiles/ / logs/ / states/ / gateway/
└── desktop-installed.json (after local desktop build)
```

To migrate/back up:

1. Stop Desktop/gateway;
2. Copy the whole `~/.deapth` (including `runtime/` if you want offline/self-contained continued use) or just the data/profile directories;
3. Set the same `DEAPTH_HOME` (or restore to default) on the target and start;
4. Ensure `.env` permissions are `0600`; the global command lives at `~/.deapth/bin/deapth` (linked from `~/.local/bin/deapth` on POSIX, `%USERPROFILE%\.deapth\bin\deapth.cmd` on Windows).

Each profile stores its own `config.yaml`, `skills/`, `mcp/`, `plugins/`, `persona/`, `memories/`, `sessions/`; workspace data lives in `~/.deapth/workspace/`.

## Uninstall

- **CLI/TUI/source**: `deapth uninstall --purge --yes` removes the launchers, the global `~/.local/bin/deapth` symlink, the PATH block the installer added to your shell rc, and `~/.deapth` (data included); omit `--purge` to keep your data;
- **Desktop**: delete the app; on exit it only stops a gateway it spawned itself, leaving reused external gateways untouched;
- **Data (careful)**: `deapth uninstall --purge --yes` (or `rm -rf ~/.deapth`) removes config, secrets, sessions, skills, memory, profiles, workspaces and cron outputs irreversibly — back up first.

## Third-party dependencies & local installation guidance

| Dependency | Purpose | Bundled? | Local install | Alternative |
| --- | --- | --- | --- | --- |
| Node.js v26.12.1 | CLI/TUI/Gateway/Desktop runtime | **Yes — bundled by installer** into `~/.deapth/runtime/node` | `--use-system-node` fallback requires system Node ≥ 24 | One-click installer (auto, checksum-verified) |
| pnpm 11.28.5 | Build tooling | **Yes — private runtime** `~/.deapth/runtime/pnpm` + `runtime/bin/pnpm` | Install manually only if bypassing installer | One-click installer |
| `cua-driver` | Computer Use | **Installed by installer (optional best-effort)** into `~/.deapth/runtime/cua-driver` + `~/.deapth/bin/cua-driver` | Skip with `--skip-computer-use`; retry with `scripts/install-cua-driver.sh`/`.ps1`; set `DEAPTH_GITHUB_MIRROR` / `DEAPTH_CUA_DRIVER_URL` in restricted networks | Disable computer_use, use browser tools |
| `whisper` CLI | Local STT | No | `pip install openai-whisper` / conda | Cloud STT in Voice settings |
| `say` | macOS local TTS | Built-in on macOS | None | Cloud TTS |
| `espeak` / `espeak-ng` | Linux local TTS | No | System package manager | Cloud TTS |
| `bun` / `uv` | Runtime for some skill/plugin scripts | No | Official install docs | Choose skills/plugins without them |
| Chrome/Chromium | Browser automation / preview | No | Install Chrome/Chromium | web_search/web_fetch or disable browser toolset |

Voice / Plugins / MCP pages detect missing dependencies and show explicit messages; nothing fails silently.

## Migrating from old docs/versions

- `docs/` is now a VitePress site; `docs/todo` is the owner's private todo file and excluded from build;
- old design markdown files can be restored from Git history if needed;
- `deapth config validate` helps migrate deprecated config fields.
