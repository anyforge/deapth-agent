# Tools & Toolsets

Deapth controls agent capabilities through **toolsets**. Configure `agent.enabled_toolsets / disabled_toolsets`, pass `--toolsets` on the CLI, or toggle individual tools in Desktop **Agents & Tools → Tools** (persisted to `agent.disabled_tools`).

## Common toolsets

| Toolset | Tools | Purpose |
| --- | --- | --- |
| `file` | `read_file`, `write_file`, `patch`, `search_files` | File read/write/fuzzy edit/search |
| `terminal` | `terminal`, `process_manage` | Shell commands and background processes |
| `web` | `web_search`, `web_fetch` | Web search and page fetch |
| `search` | `web_search` | Search only |
| `skills` | `skills_list`, `skill_view`, `skill_manage`, `skill_market` | Skill discovery and CRUD |
| `memory` | `memory`, `memory_search`, `memory_get`, `memory_timeline`, `memory_recall`, `memory_admin` | Layered memory read/write/search/admin |
| `session_search` | `session_search` | Search past sessions (FTS5) |
| `delegation` | `delegate_task` | Spawn isolated subagents |
| `cronjob` | `cronjob_manage` | Manage scheduled jobs |
| `todo` | `todo_list` | Multi-step planning |
| `clarify` | `clarify` | Ask clarifying questions |
| `code_execution` | `execute_code` | Python scripts calling tools (PTC) |
| `vision` | `vision_analyze` | Image understanding (needs vision capability) |
| `video` | `video_analyze` | Video analysis (opt-in) |
| `image_gen` | `image_generate` | Image generation |
| `video_gen` | `video_generate` | Video generation |
| `tts` | `text_to_speech` | Text-to-speech |
| `browser` | `browser_exec`, `browser_cdp`, `browser_dialog`, `browser_vault` | CDP browser automation |
| `computer_use` | `computer_use` / `mcp__cua-driver-mcp__*` | Background desktop control (cua-driver) |
| `workflow` | `workflow`, `ralph` | Subagent workflow orchestration (opt-in) |
| `connections` | `manage_connections` | Remote connector discovery/execution/auth |

Composite toolsets include `deapth-cli` (full interactive), `deapth-cron` (cron default), `coding`, `debugging`, `safe`.

## Built-in tools at a glance

| Tool | Description |
| --- | --- |
| `terminal` | Shell execution under approval/timeout |
| `read_file` / `write_file` / `patch` / `search_files` | File operations |
| `web_search` / `web_fetch` | Search and extraction |
| `skills_list` / `skill_view` / `skill_manage` | Skill CRUD and atomic batch ops |
| `memory` / `memory_search` / `memory_recall` | Memory operations |
| `delegate_task` | Subagent delegation |
| `cronjob_manage` | Cron lifecycle |
| `todo_list`, `clarify`, `execute_code` | Planning, clarification, PTC scripts |
| `vision_analyze`, `video_analyze`, `text_to_speech` | Multimodal |

## Output & security

- Long tool outputs are truncated head+tail and spilled to files;
- Approval gates cover dangerous commands/writes/tool approvals;
- File tools respect `security.*` path scopes and workspace sandbox boundaries;
- Tool calls feed Trace, Done summaries and session event logs.

```yaml
agent:
  enabled_toolsets: [deapth-cli]
  disabled_toolsets: []
  disabled_tools: []
```

```bash
deapth run --toolsets web,file "research and write a file"
deapth run -t safe "read-only analysis"
```
