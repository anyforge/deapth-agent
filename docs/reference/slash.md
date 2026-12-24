# Slash Commands Reference

Type `/` in TUI/Desktop to open the command panel, or use these core slash commands (skills and plugins can register additional commands):

| Command | Description |
| --- | --- |
| `/learn [request]` | Learn a reusable skill from sources, URLs, prior work or notes |
| `/compress` | Compact current session context |
| `/skills` | List installed skills |
| `/sessions` | List live and persisted sessions |
| `/memory [text]` | Show MEMORY/USER; append text to MEMORY |
| `/model` | Show current provider and model |
| `/usage` | Show current session token usage |
| `/cron [list\|pause\|resume\|run\|remove\|history] <job>` | Manage cron jobs and history |
| `/tools [list\|enable\|disable] [name...]` | List or toggle tools |
| `/approve [once\|session\|always\|all]` | Approve pending operation |
| `/deny [all] [reason]` | Deny pending operation with optional reason |
| `/help` | List available slash commands |
| `/<skill-name> ...` | Invoke a skill by name |

> See runtime `/help` for the exact version list; plugins can register commands via `registerSlashCommand` (`slash` permission).
