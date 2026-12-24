---
name: computer-use
description: "Drive the desktop via cua-driver CLI/MCP (no wrapper tool in Deapth)."
version: 2.2.0
author: Francesco Bonacci (f-trycua), Deapth Agent
license: MIT
platforms: [macos, windows, linux]
metadata:
  deapth:
    tags: [computer-use, desktop, automation, gui, cross-platform]
    category: desktop
    related_skills: []
---

# Computer Use with cua-driver

## Deapth reality check (read first)

Deapth does **not** register a high-level `computer_use` tool. Do not look for
`computer_use` in the tool list and do not tell the user you called it.

Desktop control is provided by the locally installed `cua-driver` binary:

- **Recommended:** call `cua-driver` through the `terminal` tool (works with
  every model, no MCP setup required).
- **Optional:** connect the cua-driver MCP server in your MCP config, then use
  its `mcp__cua-driver*` tools. If those tools are not in your tool list, use
  the CLI path below instead of giving up.

Check installation first:

```bash
which cua-driver && cua-driver status
```

## Starting the daemon safely

`cua-driver call ...` needs a running daemon. If `status` says the daemon is
not running, start one. If the default socket is stale (socket file exists but
connection refused), do not waste turns deleting it under sandbox restrictions —
start a separate daemon on an isolated socket and pass `--socket` to every call:

```bash
cua-driver serve --socket /tmp/cua-driver-deapth.sock > /tmp/cua-driver-deapth.log 2>&1 &
sleep 2
cua-driver status --socket /tmp/cua-driver-deapth.sock
```

Always pass the same `--socket` to `call` and `stop`. Stop the daemon you
started when finished (and close any windows you opened):

```bash
cua-driver stop --socket /tmp/cua-driver-deapth.sock
```

## Discovering tools

The driver's vocabulary is `cua-driver list-tools` / `cua-driver describe <tool>`.
Never guess argument shapes; inspect them first.

```bash
cua-driver list-tools | head -80
cua-driver describe get_window_state
```

Common tools: `list_apps`, `list_windows`, `get_window_state`,
`get_desktop_state`, `click`, `type_text`, `press_key`, `scroll`,
`bring_to_front`, `launch_app`.

## Calling actions

```bash
cua-driver call --socket /tmp/cua-driver-deapth.sock list_apps
cua-driver call --socket /tmp/cua-driver-deapth.sock list_windows
cua-driver call --socket /tmp/cua-driver-deapth.sock get_window_state '{"pid":696,"window_id":1268,"include_screenshot":false,"max_elements":120,"max_depth":10}'
cua-driver call --socket /tmp/cua-driver-deapth.sock click '{"element_index":7}'
```

- Prefer **Accessibility tree reads** (`get_window_state` with
  `include_screenshot:false`) when you don't have vision; parse `elements` or
  `tree_markdown` locally with `python3`/`jq` in `terminal` to keep context small.
- `list_windows` returns `pid`, `window_id`, `app_name`, `title`, `bounds`,
  `is_on_screen`; use the exact `pid` + `window_id` for `get_window_state`.
- Before any element-indexed action, call `get_window_state` again for that
  `(pid, window_id)` in the same turn; indices belong to the latest snapshot.
- `get_desktop_state` can return a screenshot; only request screenshots when a
  vision-capable path is available (e.g. `vision_analyze` with configured API
  key, or `delegate_task` with an `images` list). Otherwise stay on AX trees.
- Some app launches create windows: if you open Finder/app windows yourself,
  close them when done.

## Background behavior

cua-driver actions run in the background (no cursor stealing) when the driver
supports it; if an action needs foreground focus, use `bring_to_front` and
tell the user. Do not claim success without reading back state (re-capture /
list windows / AX tree).

## Common pitfalls observed in Deapth

- Do **not** call a nonexistent `computer_use` tool or tell the user that a
  wrapper exists.
- Do **not** attempt `rm` on `~/Library/Caches/cua-driver/cua-driver.sock`
  inside workspace sandbox — it is often blocked; use a fresh `--socket`.
- `ps` may be blocked by sandbox (`operation not permitted`); use
  `lsof -U <socket>` or `cua-driver stop --socket ...` to manage your daemon.
- `osascript` to Finder can fail with permission violation (`-10004`);
  prefer cua-driver/AX actions or leave windows open if closing is blocked.
- Do not start with screenshots if vision is unavailable; read the AX tree.
