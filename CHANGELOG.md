# Changelog

All changes are recorded here. Version `1.x.x`: minor bumps for big changes, patch for small fixes, major stays untouched.

## [1.0.6] - 2026-12-25

### Fixed

- **`deapth` no longer bricks itself after an interrupted update**: if compiled modules are stale/missing (e.g. a previous `deapth update` stopped between `pnpm install` and `pnpm build`, leaving an old `lib/index.js` that imports a removed dependency), the CLI bootstrap now detects the module error, rebuilds the checkout (for `deapth update` it first runs `git pull --ff-only`), and re-execs itself. Set `DEAPTH_NO_AUTOHEAL=1` to disable.

## [1.0.5] - 2026-12-25

### Fixed

- **Clean/updated installs failed at `pnpm build`** with `Cannot find module '@deapth/llm-native'`: `packages/boot/app-boot/tsconfig.json` now references the `packages/llm/llm-native` project, so `tsc -b` builds it before app-boot on a fresh checkout (`deapth update` / one-click installer).

## [1.0.4] - 2026-12-25

### Added

- **Session groups + multi-device sidebar organization**: sidebar now has unified section headers — 📌 Pinned, custom groups (colored circle icon), 💬 Conversations — with a "＋" button to create groups and inline edit (name + color). Sessions are dragged between Pinned / groups / Conversations (single home: pinning leaves groups, grouping unpins), group headers are draggable to reorder, and the session menu gained "Move to group". Pins, groups, assignments and collapse state are stored on the gateway (`~/.deapth/states/sidebar-org.json`, `sidebar.org.get` / `sidebar.org.set` with optimistic `rev` conflict handling) and broadcast via `sidebar.org.changed`, so every connected device (local + remote gateway) stays in sync; legacy local pins migrate once.
- **Rebindable keyboard shortcuts** (`apps/deapth-gui/src/shortcuts/*`): registry of 32 actions in Hermes-style categories (Composer / Session / Navigation / View / Profiles) with per-OS defaults (mac ⌘⌃⌥⇧ display vs Windows/Linux Ctrl/Alt/Shift, Alt+←/→ history chords off macOS, `e.code` fallback for Option combos, IME-aware capture). Settings → **Keyboard shortcuts**: search, All/Bound/Unbound filters, click-to-record (Esc cancels, Backspace clears), multiple bindings per action, per-row reset + reset all, conflict detection with one-click "Use & unbind other", JSON import/export. Overrides are stored in `config.yaml` → `desktop.keybinds.overrides` (multi-device synced via `config.changed`), buttons' key hints (e.g. New session) read the live binding.
- Sidebar list header enlarged: 11.5px section labels aligned across Pinned / groups / Conversations with pill counts and 26×26 "＋" (new group) / "↻" (refresh) buttons.
- Session rows and section headers now lead with icons (chat-bubble per session, state-colored for active / working / unread; 📌 for Pinned, group color dot for groups, 💬 for Conversations).

- **Native Anthropic (Messages API) and Google Gemini adapters** (`@deapth/llm-native`, built on `@ai-sdk/anthropic` / `@ai-sdk/google`) plus `model.api_mode: auto | openai | anthropic | gemini`. `auto` picks the wire from the provider label and `base_url` host — `api.anthropic.com` → Anthropic, `generativelanguage.googleapis.com` / `aiplatform.googleapis.com` → Gemini, anything else (including LiteLLM and other gateways that translate to OpenAI format) stays on OpenAI chat completions. `model.test` / `model.detect` list models with each protocol's auth (Anthropic `x-api-key` + `anthropic-version`, Gemini `x-goog-api-key`, `models/` prefix stripped).
- **Vision fallback for non-vision models** (Hermes `vision_message_prep.py`): images are replaced by a cached description from the auxiliary vision model (`DEAPTH_VISION_MODEL`), or by a text marker pointing at `vision_analyze` when no auxiliary vision model is configured. Vision tools and the adapter now agree on the active model's capability. On the OpenAI wire, tool-result images are always turned into text descriptions (chat completions has no image part inside tool messages).
- **models.dev catalog metadata**: `model.test` consults the cached models.dev catalog (`~/.deapth/states/cache/models-dev.json`, 24 h) for context window / max output / vision before falling back to heuristics.
- **Inline image downscaling on 413 / oversized-image rejections** (Hermes `conversation_compression_image_shrink.py`): PNG / JPEG payloads are decoded and re-encoded down to a shared per-request budget (4 MB total, 128 KB floor per image) with pure-JS codecs (`pngjs` + `jpeg-js`, no native binaries); WebP/GIF fall back to the drop ladder. Results are cached per image hash + budget.
- **Reasoning replay (DeepSeek wire carriers)** (Hermes `reasoning_carriers.py`): assistant `reasoning` is carried on the message (agent-loop attaches persisted thinking on replay) and sent as `reasoning_content` only on DeepSeek-wire routes; strict hosts that reject the field get one retry without replay and are remembered.
- `testings/smoke-reasoning.mjs` (38), `testings/smoke-llm-wire.mjs` (80), `testings/smoke-llm-adapters.mjs` (49).

### Changed

- Desktop titlebar: removed the read-only current-session pill next to the traffic lights (titlebar is now blank apart from the settings button and window controls).
- Keyboard handling on desktop is consolidated into the shortcut registry (previously hardcoded ⌘K / ⌘F / ⌘⇧V handlers; new defaults include ⌘N new session, ⌘B sidebar, ⌘J inspector, ⌘1–4 inspector tabs, ⌘⇧F session search, ⌘/ shortcuts settings, Shift+X theme toggle, ⌘⇧] / ⌘⇧[ profiles).
- **Reasoning effort follows Hermes's per-vendor model.** The internal ladder (`none < minimal < low < medium < high < xhigh < max`) is clamped onto each wire's real vocabulary — nearest weaker level, declared vendor overrides first, unknown levels passed through, `none` never used as a degradation target:
  - generic OpenAI-compatible relays (`default` + own `base_url`, `custom`, vLLM, llama.cpp …) now send top-level `reasoning_effort` (previously nothing was dispatched);
  - DeepSeek V4 / `deepseek-flash`: explicit `thinking` toggle + `reasoning_effort` `low|medium|high|max` (`xhigh→max`), `thinking: disabled` when off; V3 ids get nothing;
  - Groq → `default`, Ollama → `think: false` when off, Kimi K3 (`medium→high`, `xhigh→max`) / K2, GLM-5.2 / 5.3, MiniMax-M4 (never `none`), Ox-Alpha own ladders; OpenAI reasoning models `low..xhigh` (`minimal→low`); OpenRouter `reasoning.effort`;
  - Anthropic: unified reasoning option (adaptive thinking + `output_config.effort` for Claude 4.6+, `budget_tokens` 4000/8000/16000/32000 for legacy Claude 3 / 4.0–4.5); Gemini: `thinkingConfig` (`thinkingBudget` for 2.5, `thinkingLevel` for 3/4, `includeThoughts`);
  - a route that answers 400/422 to reasoning fields is remembered and retried once without them.
- **Sampling and budgets**: temperature/top_p are omitted up-front for OpenAI reasoning families, Claude Opus 4.7+ and Gemini 3.6+ (and retried without them when a route answers "unsupported temperature"); output-token budget is resolved once per request — Gemini thinking raises `maxOutputTokens` to the 65535 ceiling (thinking tokens bill against it), Anthropic keeps `max_tokens = answer budget + thinking budget` above the thinking budget, and everything is clamped by the detected max output / context window.
- **Vision gating** honours explicit capability (`model.vision`, `model_capabilities`) over the model-name heuristic; existing `vision:false` / detected flags now actually govern image parts and `DEAPTH_VISION_MODEL` selection.
- **Request recovery and compat**: payload-too-large (413 / oversized-image 400) requests retry down a media ladder — shrink PNG/JPEG payloads, drop tool images, keep only the newest user message's images, finally text markers; Mistral routes get deterministic 9-char tool-call ids; official OpenAI requests carry a content-addressed `prompt_cache_key`.

### Fixed

- **No thinking for DeepSeek models on generic OpenAI-compatible endpoints** (`provider: default` + own `base_url`, e.g. `deepseek-flash`): the official OpenAI chat parser drops `reasoning_content` stream deltas, so no thinking events were emitted or persisted. Every non-official endpoint now goes through `@ai-sdk/openai-compatible`, which parses `reasoning_content` / `reasoning` into thinking — no provider label or model-name special case needed.
- Empty `base_url: ""` no longer crashes client construction (treated as unset / official default).

## [1.0.3] - 2026-12-25

### Fixed

- **Paste preview 403**: desktop pastes are now stored in the session workspace artifacts (`workspace/<ws>/artifacts/pastes/…` via `paste.collapse`) instead of `~/.deapth/pastes`, so clicking a `Pasted #N` chip opens the text in the preview pane; the legacy `~/.deapth/pastes` directory is also accepted by the `/artifact` endpoint so existing chips keep working.
- **Uploaded files stay out of the message text**: attachments are copied into the workspace artifacts (`artifacts/uploads/<tag>-<name>`) for a persistent reference, and the user message carries a compact `[Attached file: <name> → <path>]` line rendered as a chip — the file content is no longer inlined into the conversation/history; the model reads the stored copy by path (same as pasted text). Chips preview the stored artifact.

## [1.0.2] - 2026-12-25

### Added

- Desktop composer: pasting long text (>5 lines or >=2000 chars) now creates an attachment-style chip (`📋 Pasted #N · M lines`, `×` removes it) instead of injecting the `[Pasted text #N: … → path]` reference into the textarea; multiple pastes are supported side by side, and the submitted message still carries the references.
- Attachments accept non-image files: images stay multimodal inputs, while other files (md / txt / code / json / yaml / csv …) are passed as `[Attached file: path (name, size)]` blocks with their text inlined (up to 60k chars; larger/binary files are referenced by path only). Multiple files per message (up to 8, images + files combined) work from the picker and from drag-and-drop.
- Desktop user-message bubbles render paste references and file attachments as chips (click a paste chip to open the text in the preview pane) instead of raw `[Pasted text …]` / `📎 …` text.
- Desktop sidebar brand is now a two-part lockup — solid `DEAPTH` + a smaller gradient `AGENT` (blue → violet → pink), a fading hairline underneath and a blue/violet glow on the logo.

### Fixed

- Desktop preview pane no longer pops a blank white view for a localhost URL that merely appears in file contents (e.g. a script's `http://127.0.0.1:8080/health`): auto-preview now probes reachability first, and a failed load hides the embedded view and shows the error (Reload clears it).
- Session auto-title strips `[Pasted text #N: … → path]` references so a paste-only message doesn't become the conversation name.

### Changed

- README (en/zh) and the docs home page show demo GIFs of the TUI and Deapth Desktop (`assets/demo/`, `docs/public/demo/`), recorded against a local stub model.

## [1.0.1] - 2026-12-24

### Fixed

- **TUI leaves no blank sessions behind**: opening and closing the TUI without sending anything created a new empty session on every launch, which showed up as blank conversations in the Desktop sidebar. On startup the TUI now reuses a trailing empty session — `session.most_recent` reports `size_bytes` / `empty` — and only creates a fresh session when the latest one has content.

## [1.0.0] - 2026-12-24

First release of Deapth — a local-first AI agent runtime.

### Added

**Core runtime**
- Local-first agent runtime in TypeScript on a cordis kernel: one gateway drives three UIs (CLI, Ink TUI, Electron + React desktop) over a shared `deapth-gateway-v1` JSON-RPC protocol (WebSocket / stdio).
- Shared sessions, config, skills, memory and plugins across every UI and across remote clients.
- Session persistence (JSONL), resume, rollback, compaction, and cross-turn dedup.

**Models & providers**
- Any OpenAI-compatible endpoint; multi-provider / multi-model with fallback failover and a credential pool (round-robin / fill-first / random / least-used).
- Auto-detected model capabilities (vision, context window, max output) persisted and actually used by vision tools, compaction and budget control.
- Per-model reasoning effort, headers, extra body fields and overrides; credential cooldowns on 401/429.

**Agent loop & orchestration**
- Agent loop with turn/iteration budgets, context compaction (auto + `/compress`), plan mode, and self-improvement with a post-turn lesson graph.
- Subagents via `delegate_task` (depth, concurrency, timeout, resume, git-worktree isolation).
- ACP (Agent Client Protocol) client providers for external agent CLIs.
- Workflow orchestration (parallel/pipeline) on a worker-thread engine, with an opt-in Ralph loop tool.

**Tools & execution**
- Terminal + background processes, `execute_code` sandbox with a persistent kernel and nested-tool control, browser automation over CDP, web search/extract, MCP (stdio/HTTP/OAuth), paste and attachments.
- Tool output budgets with disk spillover, loop guardrails (warn/hard-stop thresholds), and platform sandboxes (macOS Seatbelt / Linux bwrap) with fail-closed behavior.

**Knowledge & memory**
- Persistent MEMORY.md / USER.md with char budgets and approval-gated writes; a layered memory v2 (simple / standard / advanced) with deterministic summaries, optional LLM observation, queue/batch/budget controls and a circuit breaker.
- Entity ontology (forward/backward inference, event TTL, compaction) and memory retrieval (hybrid RRF, LLM query expansion, auto-recall).
- Skills with categorized dirs, project discovery, and a skill market (Tencent SkillHub, ModelScope, ClawHub, …).

**Security**
- Output redaction (credentials never enter context/logs/sessions), path scope with writable roots, and an approval gate with dangerous-command detection, YOLO/off modes, cron/unattended dispositions and a command allowlist.

**UI & DX**
- Ink TUI and Electron desktop with four themes + accents, streaming, timestamps, diff rendering, and a Voice + multimodal path.
- Desktop Workbench **Updates** panel: checks the latest GitHub Release and how many commits the installed checkout is behind `origin/main`, with one-click **Update now** (opens a terminal running `deapth update`, quits and reopens the desktop app automatically).
- Desktop Workbench **Restart required** banner (with a Restart gateway button) whenever a startup-only setting — LLM connection params, startup-only skills/plugins keys, terminal — differs from what the running gateway booted with; docs describe exactly what is hot-applied vs restart-only.
- Rounded (macOS-style) app icons generated from `assets/logo-badge.svg` via `scripts/generate-icons.mjs`.
- `deapth uninstall` also removes the `~/.local/bin/deapth` symlink, the installer's shell-rc PATH block and (on Windows) the user PATH entry.
- Cron scheduler with catch-up, grace windows and one-shot jobs.
- User plugins (clone/install, enable/disable), i18n (en/zh), and a bilingual VitePress docs site.
- Full-text search built for Chinese and English equally (FTS5 + jieba).
- GitHub issue templates (bug report, feature request, setup help) and issue-chooser links.

**Docs**
- README (en/zh) restructured: quick start first, three installation paths (one-click installer, local checkout + installer script, source build), configuration, common commands; docs site updated to the current Workbench naming (`Workbench → …`), `deapth gui` launch command and desktop update flows.

### Changed

- New brand **Deapth** (English) / **深渊** (Chinese): package scope `@deapth/*`, directories `apps/deapth-*`, config dir `~/.deapth`, CLI command `deapth`.
- Rewrote all Chinese code comments and config comments into English.
