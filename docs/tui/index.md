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


## Paste & attachments

- **Long paste → paste chip**: pasting more than the configured threshold (lines / characters) collapses the text into a `[Pasted #N]` chip instead of flooding the composer; the full body is kept and sent to the model;
- **`Ctrl+P`**: expand/collapse paste sections under the message to read the pasted text;
- **Images**: paste a screenshot or drag-drop image files into the composer — they are attached as `[[ Image N ]]` tokens and staged into the session uploads;
- **Files**: drag-drop or `@` path completion attaches project files (paths are resolved to workspace roots).

## Commands (TUI + gateway)

TUI-only commands: `/save`, `/status`, `/branch`, `/undo`, `/rewind`, `/retry`, `/reasoning`, `/steer`, `/queue`, `/title`, `/image`, `/new`, `/help`.
Gateway commands: see [Slash Commands Reference](/reference/slash); run `/help` in the TUI for the exact list available in your profile.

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
