# Deapth GUI (`apps/deapth-gui`)

Electron desktop client for Deapth (G0 scaffold). Plan & checklists: `docs/deapth-gui-plan.md`.

## Run

```bash
pnpm gui:build       # renderer (Vite) + electron main/preload (tsc) + dist-electron/package.json
pnpm gui:start       # launch Electron (spawns/reuses local gateway)
pnpm gui:dev         # build + launch
pnpm gui:smoke       # real Electron launch smoke with isolated DEAPTH_HOME
```

Env: `DEAPTH_HOME` / `DEAPTH_PROFILE` (standard Deapth profile selection), `DEAPTH_ROOT` (repo root override for gateway bootstrap).

## Layout

- `electron/main.ts` — window (hiddenInset + vibrancy), single-instance, CSP/security, IPC whitelist
- `electron/gateway-host.ts` — spawn `scripts/serve-gateway.mjs --ws` / reuse `gateway/runtime.json`, grant IPC
- `electron/preload.ts` — `window.deapthDesktop` (getVersion / getGatewayGrant / openExternal)
- `src/` — React renderer: gateway WebSocket client, i18n (en default + zh), 4 themes, sidebar/sessions/workspace, Composer, Trace Inspector, settings modal
- `scripts/smoke-gui.mjs` — launch smoke (build artifacts, Electron process, gateway child, no fatal preload error)

## Current scope (G0)

Implemented: workspace package, Electron security baseline, window chrome, gateway spawn/grant IPC, WebSocket RPC client, minimal shell, session list/new/resume, streaming prompt, activity cards, Trace inspector, theme/language switch, focus-ring composer, minimal status bar, smoke gate.

Next (G1+): queue/steer/approval/clarify cards, full Composer slash panel, workspace switcher/management + breadcrumbs, Trace payload expansion/filters, browser WebContentsView preview, remote connection manager, plugins/themes hubs, packaging.


## Permissions & platform
- macOS first: microphone/screen-recording are only requested when voice/browser capture is triggered; denial shows an explicit error and retry path.
- Files: only paths returned by native open/save dialogs, drag/drop, workspace roots, or gateway `artifact` HTTP (path-fenced).
- Remote gateway: non-loopback requires `wss://`; ticket stored via Electron `safeStorage` encrypted, never shown again; `connections.json` is 0600 in userData.

## Plugins & themes
- Gateway plugins: `<DEAPTH_HOME>/plugins` (shown in Workbench → Plugins, managed via config/CLI).
- UI plugins: `<DEAPTH_HOME>/plugins/ui/<id>/plugin.json` + `entry.renderer`; preview runs in `sandbox="allow-scripts"` iframe after permission confirmation; no Node/Electron/host storage.
- Themes: built-in Graphite/Midnight/Paper/Terminal + `.deapththeme.json` import/export (tokens whitelist), custom tokens persisted in localStorage; Reset theme clears custom overrides.

## Troubleshooting
- `gateway unavailable` → check `DEAPTH_HOME`, local `scripts/serve-gateway.mjs`, or switch Remote Gateways to local.
- Blank window / preload error → run `pnpm gui:build`; smoke gate: `pnpm gui:smoke`.
- Diagnostics → Run doctor executes `deapth-cli doctor --json`; logs under `~/.deapth/logs`.
- Window off-screen → delete `window-state.json` in userData; startup validates display bounds automatically.
