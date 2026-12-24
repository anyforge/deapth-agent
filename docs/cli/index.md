# CLI

`deapth` is the command-line entry point for scripts, automation and terminal use. Every command supports `--help`; global options include `--profile`, `--workspace`, `--gateway`.

```bash
deapth --help
deapth <command> --help
```

## Global options

| Option | Description |
| --- | --- |
| `--profile <name>` | Use a specific profile |
| `--workspace <name|.>` | Use a workspace (`.` binds current directory) |
| `--gateway <auto|file>` | Attach to a running gateway (`auto` reads `~/.deapth/gateway/runtime.json`) |
| `--verbose / -v` | Verbose output |
| `--version / -V` | Show version |

## Chat & sessions

```bash
deapth                                   # interactive TUI
deapth chat
deapth run "Summarize this repository"
deapth chat -q "Explain this error" --oneshot
deapth run -Q --format text "hello"
deapth run --format stream-json "hello"

deapth sessions list
deapth sessions resume <id>
deapth sessions rename <id> "New title"
deapth sessions export <id> [output] --format json|jsonl|md
deapth sessions delete <id>
deapth sessions prune
deapth sessions optimize
deapth sessions repair --check-only
```

Chat options include `-q/--query`, `--query-file`, `--oneshot`, `-m/--model`, `--provider`, `--base-url`, `--api-key`, `--reasoning`, `-t/--toolsets`, `-s/--skills`, `-r/--resume`, `-c/--continue`, `--in`, `-w/--worktree`, `--checkpoints`, `--yolo`, `--safe-mode`, `--max-turns`, `--ignore-user-config`, `--ignore-rules`, `--pass-session-id`.

## Skills

```bash
deapth skills list [query] [--json]
deapth skills view <name> [file_path]
deapth skills search <query> [--source skillhub,modelscope,clawhub|all]
deapth skills inspect <name>
deapth skills create <name> [--description D] [--body TEXT]
deapth skills install <path|git-url|github:owner/repo|source:id> [--version V] [--skill N|--all] [--force]
deapth skills update <name...> | --all [--force]
deapth skills info <source:id>
deapth skills sources
deapth skills uninstall <name>
deapth skills manage '<json>'
deapth skills list-files <name>
deapth skills write-file <name> <file_path> <content>
deapth skills remove-file <name> <file_path>
deapth skills check [--json]
deapth skills audit [--json]
deapth skills trust <path> / untrust <path>
```

## Memory

```bash
deapth memory get memory|user
deapth memory set memory|user <text>
deapth memory read memory|user
deapth memory search <query>
deapth memory add memory|user|transient <text>
deapth memory project-read
deapth memory project-add <text>
deapth memory consolidate
deapth memory status
deapth memory audit --json
deapth memory doctor
deapth memory rebuild
deapth memory mode <mode>
deapth memory recall <query>
deapth memory prune
deapth memory compact
```

## Config & models

```bash
deapth config get <key>
deapth config set <key> <value>
deapth config unset <key>
deapth config show
deapth config path
deapth config validate
deapth model --list
deapth fallback list|add|remove|clear|test
deapth skin list|use
```

## MCP & plugins

```bash
deapth mcp list
deapth mcp get <name>
deapth mcp test <name>
deapth mcp install <name> <json|spec>
deapth mcp remove <name>
deapth mcp enable <name>
deapth mcp disable <name>
deapth mcp login <name>
deapth mcp logout <name>

deapth plugins list
deapth plugins validate <path>
deapth plugins install <path|git|zip>
deapth plugins remove <name>
deapth plugins enable <name>
deapth plugins disable <name>
deapth plugins search <query>
deapth plugins update
deapth plugins adopt
```

## Profile / Workspace / Gateway / Ops

```bash
deapth profile list|use|create|delete|show|describe|rename|export|import
deapth workspace list|new|use|show|rename|bind-project|remove
deapth gateway run / status / attach
deapth status
deapth doctor [--json] [--fix]
deapth bundles list|show|create|delete|reload
deapth curator status|clusters|archived|restore|prune|absorb
deapth cron ...
deapth logs ...
deapth backup ...
```

## Advanced & operations commands

Additional command domains in the registry (all support `--help`):

| Domain | Commands |
| --- | --- |
| Bundles | `deapth bundles list|show|create|delete|reload` |
| Skill curation | `deapth curator status|clusters|archived|restore|prune|absorb` |
| Credential vault | `deapth vault list|add|remove|key|sources|status` |
| Memory ontology | `deapth ontology stats|entities|relations|events|neighbors|query` |
| Learning journey | `deapth journey` |
| Skins | `deapth skin list|use` |
| Lifecycle hooks | `deapth hooks list` (and config) |
| Model fallback | `deapth fallback list|add|remove|clear|test` |
| Approvals | `deapth approval list` / `allow <pattern>` |
| Diagnostics | `deapth status`, `deapth doctor [--json] [--fix]`, `deapth logs` |
| Backup/restore | `deapth backup` |
| Monitoring | `deapth monitoring export` |
| Security scan | `deapth security [--json]` |
| Profile import/export | `deapth profile export|import`, `deapth profile describe` |
| Config tools | `deapth config migrate`, `deapth config locale`, `deapth config validate` |
| Gateway | `deapth gateway run|status|attach` |

> Command sets evolve; run `deapth <command> --help` for the exact options of your version.
