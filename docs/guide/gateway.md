# Desktop & Gateway

Deapth Desktop connects to a local or remote **Deapth Gateway** instead of calling models directly. Understanding their lifecycle helps with stability, upgrades and troubleshooting.

## On Desktop startup

1. Read `gateway/runtime.json` for the current profile (PID, URL, ticket, `app_version`);
2. **Real health probe**: WebSocket handshake + `gateway.capabilities`, not just PID/file checks;
3. Decide:
   - **No gateway** → Desktop spawns `scripts/serve-gateway.mjs` via `ELECTRON_RUN_AS_NODE`, then probes and validates version/protocol;
   - **Same-version healthy gateway** → reuse, no second daemon;
   - **PID alive but handshake fails/hung** → verify process is Deapth gateway, SIGTERM then SIGKILL fallback, then spawn fresh;
   - **Older gateway (Desktop just updated)** → gracefully stop old gateway, spawn new version;
   - **Newer gateway (runtime updated independently and protocol-compatible)** → reuse; status bar shows gateway vX and Desktop vY;
   - **Runtime/Desktop version mismatch when spawning** → explicit error instead of silent failure.

## Ownership & exit

- Desktop only stops the gateway **it spawned itself**;
- Reused external gateways (e.g. launched by TUI or `deapth gateway run`) stay alive when Desktop quits;
- Next startup probes and reuses them.

## Unilateral restart

- **Gateway restarts/crashes**: WebSocket `onClose` triggers exponential backoff reconnect; reconnect requests a fresh grant: owned child dead → auto respawn; external restart → read new `runtime.json` + probe; hung owned child → stop and restart.
- **Desktop restarts alone**: existing healthy gateway is probed and reused.
- **Manual restart**: Gateways → Local gateway card → **Restart gateway** stops owned or verified external local gateway, clears cache; renderer reconnects and Desktop spawns a fresh gateway.

## Unilateral update

- **Desktop updated**: old live gateway detected and replaced automatically; newly spawned gateway is probed and must match Desktop `app_version`.
- **Gateway/runtime updated independently**: newer compatible gateway reused; unhealthy newer gateway restarted; runtime-only mismatch with no gateway produces a clear error.

## Remote gateways

- `ws://` loopback only; non-loopback requires `wss://`;
- Ticket required, encrypted with Electron `safeStorage`;
- New remote gateway runs **Probe connection** (real WebSocket handshake + capabilities version lookup) before saving;
- Cards show URL, ticket status and version.

## Status & diagnostics

- Status bar shows local/remote and `gateway vX`;
- About & Diagnostics offers copy diagnostics, `deapth-cli doctor --json`, and OS privacy settings shortcuts;
- Logs: `~/.deapth/logs/`.
