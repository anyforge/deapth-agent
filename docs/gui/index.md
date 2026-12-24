# Deapth Desktop GUI

Deapth Desktop is an Electron + React client sharing the same gateway, sessions, skills, memory and config with CLI/TUI. Beyond chat it includes a **Workbench settings center**, Trace, preview pane and visual customization.

## Install & launch

```bash
deapth gui        # opens the installed Deapth Desktop (after install.sh --include-desktop)
deapth install --desktop --cn   # build & install the desktop app locally (if not done yet)

# From a source checkout (development)
pnpm install
pnpm build
pnpm gui:dev      # builds deapth-gui and launches Electron
pnpm gui:build    # GUI build only
```

It launches/reuses the local gateway automatically; see [Desktop & Gateway](/guide/gateway).

## Main window

- **Sidebar**: workspace switcher, session list (title + timestamp + pin/menu), new session, profile switcher;
- **Chat area**: title, Trace/Preview buttons, message stream, sources/file changes, composer and status row;
- **Inspector**: Trace and browser Preview;
- **Status bar**: connection, local/remote, gateway version, context, language, shortcuts, Desktop version.

### Chat UX

- Streaming turns with alternating thinking/tool/intermediate items, spinner for running items, latest expanded;
- Intermediate replies and in-turn steer (new messages inject into the current turn without `[interrupted]` new sessions);
- Done summary expands thinking/tools/intermediate replies and timings;
- Sources/file changes rendered as vertical Markdown lists, auto-collapsed above 5 items, open/copy actions;
- Long paste is stored as a paste file for on-demand reading;
- Model pill opens provider/model and reasoning selector;
- Microphone button follows Voice settings (record → transcribe → fill);
- Long conversations load pages with render limits.

## Workbench settings

Gear icon opens a draggable/resizable window with persisted bounds.

### Appearance
- Language, UI font size, chat font size (12–16px);
- Accent colors and four themes (Graphite / Midnight / Paper / Terminal);
- Reduce transparency, reduce motion, density;
- **Glass effect**: frosted blur toggle + 4–32px intensity;
- **Chat background image**: local image, default none, **opacity slider 5%–95% (default 30%)** for readability in light theme; change/clear;
- Theme import/export and token editor.

### Models & Providers
Provider list/add/edit/delete/Use/Test/Detect models; Base URL, key env, write-only API key, models, temperature/top_p/max_tokens/context_length; capability persistence and `model.select`; see [Models](/guide/models).

### Secrets & Env
Central `.env`/env management with source/reference badges, Add / Edit (loads current value) / Delete; key env fields reference these names.

### Agents & Tools
Agent runtime limits/retries/timeouts, delegation settings (configuration only), approvals mode and tool toggles.

### Voice
Presets (local speech, OpenAI, Groq, SiliconFlow, DashScope), STT/TTS provider/model/base URL/key env/voice/language, status checks (local binaries/keys), Test TTS. Local STT uses `whisper` CLI on PATH; local TTS uses `say` (macOS) / `espeak` (Linux); cloud providers use OpenAI-compatible `/audio/transcriptions` and `/audio/speech`.

### Skills
ZIP upload (single, flat multi, category layout; atomic validation/dedupe), built-in and custom market sources with enable/disable, grouped scrollable search results, install with category choice, installed cards with Delete only.

### MCP Servers
Timeout/retry settings; paste JSON import supporting `mcpServers`/single/array, stdio/local, http/remote/sse and auth (tokens auto-converted to Secrets placeholders); preview; installed cards with Test / Enable-Disable / Delete.

### Plugins
Plugin config, ZIP upload (gateway/UI plugins), online GitHub search with install cards, installed gateway/UI cards with Preview and Delete.

### Memory
Grouped cards for memory/user/transient, multi-line add editor, inline edit/delete and search.

### Cron
Rich job form (schedule presets, prompt, deliver, repeat, skills, toolsets, context_from, workdir, timezone, wrap, script, options); job cards; scrollable Recent executions with View result modal + Copy.

### Workspaces
Reload, existing workspaces (Use/Rename/Remove), new workspace form.

### Profiles
Reload, profile cards (Configure/Switch/Rename/Delete); Configure toggles Skills/MCP/Plugins; New profile with persona blocks (Identity/Soul/Rules/Tools) and asset clone source.

### Gateways
Local and remote gateway cards with version numbers; Restart gateway; new remote gateway with aligned Name/URL/Ticket fields and Probe connection before save.

### About & Diagnostics
Version, built-in Check updates, copy diagnostics, Run doctor, logs path, vertical system permissions list (Microphone, Screen Recording, Files & Folders, Clipboard, Accessibility, Automation, Full Disk Access, Camera, Local Network, Notifications, Bluetooth).

## Shortcuts

`Cmd/Ctrl+K` command palette, `Cmd/Ctrl+N` new session, `Cmd/Ctrl+,` settings, `Esc` closes overlays/menus in order.
