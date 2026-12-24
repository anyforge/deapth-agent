# Cron Jobs

Cron runs agent tasks on a schedule and persists execution records and outputs, manageable from CLI, TUI and GUI.

## Jobs

Fields: `name`, `schedule` (cron or natural), `prompt`, `deliver`, `repeat`, `skills`, `enabled_toolsets`, `context_from`, `workdir`, `timezone`, `script`, `no_agent`, `catch_up`, `continuity`, `attach_to_session`, `pinned`, `wrap_response`.

## GUI form

**Workbench → Cron → New cron job** includes job name, schedule with presets, multi-line prompt, optional script, deliver, repeat, skills, toolsets, context from sessions, workdir, timezone, wrap response, and options (catch up, continuity, attach, pin model, no agent). Editing refills all fields.

## Executions

Recent executions is a scrollable card list (up to 50): job name, status, trigger, start/end, output chars, error; **View result** opens a modal with saved output and **Copy**; Esc/backdrop closes.

## CLI

```bash
deapth cron list
deapth cron create --name "daily-report" --schedule "0 9 * * *" --prompt "..."
deapth cron pause <id>
deapth cron resume <id>
deapth cron run <id>
deapth cron remove <id>
deapth cron status
deapth cron history <id>
```

## Scheduler settings

`cron.tick_interval_seconds`, `cron.catch_up_missed`, `cron.script_timeout_seconds`, `cron.script_kill_grace_seconds`, `cron.grace_min_seconds`, `cron.grace_max_seconds`, `cron.oneshot_grace_seconds` (hot-applied; tick changes re-arm the timer).

Storage: `~/.deapth/cron/` (`jobs.json`, `executions.db`, `output/<job-id>/<timestamp>.md`, `deliveries/`).
