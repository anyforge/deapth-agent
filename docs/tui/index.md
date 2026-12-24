# TUI

The Deapth TUI is a full-screen Ink (terminal React) interface sharing the same gateway, sessions, skills, memory and config as CLI/Desktop.

## Launch

```bash
deapth                    # default interactive TUI
deapth chat
node apps/deapth-tui/bin/deapth-tui.mjs
```

## Layout

- **Top/status bar**: connection, model/provider, context usage, cache hit, voice/background state;
- **Transcript**: user messages, thinking, tool calls (typed icons + durations), intermediate replies, final reply, sources/file changes;
- **Composer**: multi-line input, slash command panel, `@` path completion, voice button;
- **Overlays**: session list, workspace switch, settings/model menu, approvals and clarifications;
- **Done summary**: per-turn duration, tool count, first token time, token stats and ordered expandable details.

## Interactions

| Action | Description |
| --- | --- |
| `Enter` | Send (IME composition does not accidentally submit) |
| `Shift+Enter` | New line where terminal supports it |
| `/` | Open slash command panel |
| `@` | File/path completion |
| `Esc` | Close menus/overlays or interrupt |
| Model menu | Switch provider/model and reasoning effort (off…max) |
| Voice button | Voice input via STT config |
| Trace/details | Expand thinking, tools, intermediate replies and final reply |

## Slash commands

Includes `/learn`, `/skills`, `/compress`, `/approve`, `/deny`, `/cron`, `/model`, `/config` and skill-provided slash commands. See [Slash Commands Reference](/reference/slash) and runtime `/help` for the exact list.

## Session persistence

Sessions, message metadata (sources, file changes), Done summaries and display snapshots are persisted so restored sessions render consistently. Use `--resume <id>` or `--continue`.

## TUI vs Desktop

| Scenario | Recommendation |
| --- | --- |
| Servers / SSH / pure terminal | TUI |
| Scripts & pipelines | CLI `deapth run` |
| Desktop environment, graphical settings, browser preview | Deapth Desktop |
| Rich visuals/preview | Deapth Desktop |

> One gateway per profile: attach TUI to the Desktop gateway (`--gateway auto`) or use a separate profile if both run at once.
