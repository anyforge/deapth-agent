# Memory

Deapth memory is layered persistent text storage for facts, user profile and short-lived context.

## Layers

| Layer | Purpose |
| --- | --- |
| `memory` | Agent's long-term notes |
| `user` | User profile / preferences |
| `transient` | Short-lived memory with TTL and decay |

## GUI

**Workbench → Memory**: grouped cards with attached headers, multi-line add editor, inline card edit/delete, search. Settings: mode, entry max chars, archive on cleanup, transient enabled and TTL days — all hot-applied via `MemoryService.updateRuntimeConfig`.

## CLI

```bash
deapth memory get memory|user
deapth memory set memory "Project uses pnpm"
deapth memory add user "Prefers Chinese"
deapth memory search <query>
deapth memory recall <query>
deapth memory status
deapth memory doctor
deapth memory rebuild
deapth memory prune
deapth memory compact
deapth memory mode standard|simple|advanced
```

## Config

```yaml
memory:
  mode: standard
  entry_max_chars: 1000
  archive_enabled: true
  transient:
    enabled: true
    ttl_days: 7
```

Agent tools expose memory read/write/search/timeline/recall/admin and are subject to approval policy.
