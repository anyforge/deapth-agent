/**
 * CLI command registry: single source of truth, driving `deapth --help`, `deapth <cmd> --help`,
 * `deapth <cmd> <sub> --help`, unknown-subcommand hints, shell completion.
 * Copy adapted from Hermes (description/usage/options), grouped by domain.
 */

export interface OptionSpec {
  flag: string
  aliases?: string[]
  arg?: string
  desc: string
}

export interface SubSpec {
  name: string
  aliases?: string[]
  desc: string
  usage?: string
  options?: OptionSpec[]
  examples?: string[]
}

export interface CommandSpec {
  name: string
  aliases?: string[]
  group: string
  summary: string
  description?: string
  usage?: string
  options?: OptionSpec[]
  subcommands?: SubSpec[]
  examples?: string[]
}

export const GLOBAL_OPTIONS: OptionSpec[] = [
  { flag: '--help', aliases: ['-h'], desc: 'show this help message and exit' },
  { flag: '--version', aliases: ['-V'], desc: 'print version and exit' },
  { flag: '--gateway', arg: '<auto|file>', desc: 'attach to a running gateway (auto = ~/.deapth/gateway/runtime.json, or pass a grant JSON file)' },
  { flag: '--profile', arg: '<name>', desc: 'use an isolated profile (overrides sticky active profile for this run)' },
  { flag: '--workspace', arg: '<name|.>', desc: 'use a workspace in the current profile (`.` = bind current directory)' },
  { flag: '--verbose', aliases: ['-v'], desc: 'verbose output' },
]

const CHAT_OPTIONS: OptionSpec[] = [
  { flag: '--query', aliases: ['-q'], arg: '<text>', desc: 'query to run; with --oneshot (or non-TTY) answers and exits' },
  { flag: '--query-file', arg: '<path>', desc: "read the single query from a file ('-' reads stdin)" },
  { flag: '--oneshot', desc: 'with -q/--query-file: answer and exit instead of seeding an interactive session' },
  { flag: '--model', aliases: ['-m'], arg: '<model>', desc: 'model to use for this run' },
  { flag: '--provider', arg: '<provider>', desc: 'inference provider for this run' },
  { flag: '--base-url', arg: '<url>', desc: 'OpenAI-compatible endpoint override for this run' },
  { flag: '--api-key', arg: '<key>', desc: 'API key override for this run only (never persisted)' },
  { flag: '--reasoning', arg: '<level>', desc: 'reasoning effort: none/minimal/low/medium/high/xhigh/max' },
  { flag: '--toolsets', aliases: ['-t'], arg: '<list>', desc: 'comma-separated toolsets to enable for this run' },
  { flag: '--skills', aliases: ['-s'], arg: '<list>', desc: 'preload one or more skills (repeat or comma-separate)' },
  { flag: '--quiet', aliases: ['-Q'], desc: 'quiet mode: only final response (suppress banner/tool previews)' },
  { flag: '--format', arg: '<text|stream-json>', desc: "single-query output format ('stream-json' emits JSONL events)" },
  { flag: '--resume', aliases: ['-r'], arg: '<session_id|latest>', desc: 'resume a previous session by id (or latest)' },
  { flag: '--continue', aliases: ['-c'], arg: '[name]', desc: 'resume the most recent session (optional name filter)' },
  { flag: '--in', arg: '<dir>', desc: 'change into DIR before starting (project dir / cwd)' },
  { flag: '--worktree', aliases: ['-w'], desc: 'run in an isolated git worktree' },
  { flag: '--checkpoints', desc: 'enable filesystem checkpoints before destructive file operations' },
  { flag: '--yolo', desc: 'auto-approve dangerous operations for this session' },
  { flag: '--safe-mode', desc: 'conservative mode: deny dangerous operations without prompting' },
  { flag: '--max-turns', arg: '<N>', desc: 'max tool-calling iterations per turn' },
  { flag: '--ignore-user-config', desc: 'ignore user config.yaml for this run' },
  { flag: '--ignore-rules', desc: 'ignore AGENTS.md / rules files for this run' },
  { flag: '--pass-session-id', desc: 'print the session id on stdout exit (for scripts)' },
]

export const COMMANDS: CommandSpec[] = [
  {
    name: 'chat', aliases: ['tui', '--tui'], group: 'chat & sessions',
    summary: 'Interactive chat with the agent (default: TUI in a terminal; --cli for classic line mode)',
    usage: '[options]',
    options: [...CHAT_OPTIONS, ...GLOBAL_OPTIONS.filter((g) => g.flag === '--gateway' || g.flag === '--profile' || g.flag === '--workspace')],
    examples: ['deapth', 'deapth chat -q "summarize this repo" --oneshot', 'deapth chat -m deepseek-chat --provider deepseek -s my-skill'],
  },
  {
    name: 'run', group: 'chat & sessions',
    summary: 'One-shot query: stream the final response to stdout',
    usage: '[options] "<prompt>"',
    options: CHAT_OPTIONS,
    examples: ['deapth run "explain this error"', 'deapth run -Q --format text "hello"'],
  },
  {
    name: 'sessions', group: 'chat & sessions',
    summary: 'List and manage past sessions',
    usage: '<subcommand> [options]',
    subcommands: [
      { name: 'list', aliases: ['ls'], desc: 'List recent sessions', usage: '[--limit N] [--json]', options: [{ flag: '--limit', aliases: ['-n'], arg: '<N>', desc: 'max sessions (default 30)' }, { flag: '--json', desc: 'machine-readable output' }] },
      { name: 'resume', aliases: ['r'], desc: 'Resume a session interactively', usage: '<id>' },
      { name: 'rename', desc: 'Rename a session', usage: '<id> <title>' },
      { name: 'export', desc: 'Export a session to JSON/JSONL/markdown', usage: '<id> [output] [--format json|jsonl|md]' },
      { name: 'delete', aliases: ['rm'], desc: 'Delete a session', usage: '<id>' },
      { name: 'prune', desc: 'Delete old sessions', usage: '[--days N] [--keep N] [--json]' },
      { name: 'optimize', desc: 'Reclaim disk space (merge/compact indexes)' },
      { name: 'repair', desc: 'Repair malformed session files', usage: '[--check-only] [--no-backup]' },
    ],
  },
  {
    name: 'skills', group: 'skills & memory',
    summary: 'Search, install, configure, and manage skills',
    usage: '<subcommand> [options]',
    subcommands: [
      { name: 'list', aliases: ['ls'], desc: 'List installed skills', usage: '[query] [--json]' },
      { name: 'view', desc: 'Show a skill\'s SKILL.md (or a supporting file)', usage: '<name> [file_path]' },
      { name: 'search', desc: 'Search local skills by default; pass --source to search remote markets', usage: '<query> [--source skillhub,modelscope,clawhub|all] [--limit N] [--json]' },
      { name: 'inspect', desc: 'Preview a skill without invoking it (alias for view)', usage: '<name>' },
      { name: 'create', desc: 'Create a local skill (SKILL.md with frontmatter)', usage: '<name> [--description D] [--body TEXT]' },
      { name: 'install', desc: 'Install from local dir, git URL, GitHub repo, or market source:id', usage: '<path|git-url|github:owner/repo|source:id> [--version V] [--skill N|--all] [--force]' },
      { name: 'update', desc: 'Update market-installed skills using provenance hashes', usage: '<name...> | --all [--force]' },
      { name: 'info', desc: 'Show remote skill metadata and SKILL.md preview', usage: '<source:id> [--json] [--preview N]' },
      { name: 'sources', desc: 'List skill market sources and enabled state' },
      { name: 'uninstall', aliases: ['remove', 'rm'], desc: 'Remove a skill from ~/.deapth/skills', usage: '<name>' },
      { name: 'manage', desc: 'Batch skill operations via JSON (create/patch/write_file/remove_file/rename/delete/list_files)', usage: "'<json>'" },
      { name: 'list-files', desc: 'List supporting files of a skill', usage: '<name>' },
      { name: 'write-file', desc: 'Write a supporting file into a skill directory', usage: '<name> <file_path> <content>' },
      { name: 'remove-file', desc: 'Remove a supporting file from a skill', usage: '<name> <file_path>' },
      { name: 'check', desc: 'Check local skills integrity (name/description/SKILL.md)', usage: '[--json]' },
      { name: 'audit', desc: 'Audit installed skills (provenance / duplicate names)', usage: '[--json]' },
      { name: 'browse', desc: 'Browse installed skills (local catalog)', usage: '[--category C]' },
      { name: 'trust', desc: 'Trust a project so its repo-local skills are loaded', usage: '<path>' },
      { name: 'untrust', desc: 'Revoke project-skill trust', usage: '<path>' },
      { name: 'reset', desc: 'Reset a builtin/user-modified skill to default', usage: '<name>' },
    ],
  },
  {
    name: 'bundles', group: 'skills & memory',
    summary: 'Create, list, and manage skill bundles (aliases for multiple skills)',
    usage: '<subcommand> [options]',
    subcommands: [
      { name: 'list', aliases: ['ls'], desc: 'List installed skill bundles', usage: '[--json]' },
      { name: 'show', desc: 'Show one bundle\'s contents', usage: '<name>' },
      { name: 'create', desc: 'Create a skill bundle', usage: '<name> <skill...>' },
      { name: 'delete', aliases: ['rm'], desc: 'Delete a skill bundle', usage: '<name>' },
      { name: 'reload', desc: 'Re-scan the bundles directory and report changes' },
    ],
  },
  {
    name: 'curator', group: 'skills & memory',
    summary: 'Background skill maintenance (curator) — status, run, archive, pin',
    usage: '<subcommand> [options]',
    subcommands: [
      { name: 'status', desc: 'Show curator status and skill stats' },
      { name: 'clusters', desc: 'List merge candidate clusters' },
      { name: 'archived', desc: 'List archived skills' },
      { name: 'restore', desc: 'Restore an archived skill', usage: '<name>' },
      { name: 'prune', desc: 'Archive a skill', usage: '<name> [reason]' },
      { name: 'absorb', desc: 'Absorb one skill into another', usage: '<name> <into> [reason]' },
    ],
  },
  {
    name: 'memory', group: 'skills & memory',
    summary: 'Read / write built-in memory (MEMORY.md / USER.md / project AGENTS.md)',
    usage: '<subcommand> [options]',
    subcommands: [
      { name: 'get', desc: 'Print a memory file (memory | user)', usage: '<memory|user>' },
      { name: 'set', desc: 'Replace a memory file content', usage: '<memory|user> <content>' },
      { name: 'read', desc: 'Show memory usage and entries', usage: '<memory|user>' },
      { name: 'search', desc: 'Search the memory index (FTS5)', usage: '<query> [--limit N] [--json]' },
      { name: 'add', desc: 'Append an entry', usage: '<memory|user> <text>' },
      { name: 'project-read', desc: 'Read project memory chain (AGENTS.md/CLAUDE.md)', usage: '[dir]' },
      { name: 'project-add', desc: 'Append a project memory bullet to the nearest AGENTS.md', usage: '<text> [dir]' },
      { name: 'consolidate', desc: 'Consolidate/compact a memory file, or --v2 for v2 observations/facts/pages', usage: '<memory|user> | --v2 [--dry-run]' },
      { name: 'status', desc: 'Show memory v2 status (mode/index/queue/budget/losses)' },
      { name: 'audit', desc: 'Audit memory v2 (counts/duplicates/sources/stale)' },
      { name: 'doctor', desc: 'Check and heal memory v2 storage (JSONL tails, index rebuild)' },
      { name: 'rebuild', desc: 'Rebuild memory v2 SQLite read model from truth files' },
      { name: 'mode', desc: 'Set memory mode', usage: '<simple|standard|advanced>' },
      { name: 'reflect', desc: 'Refresh memory pages / LLM reflection (if enabled)' },
      { name: 'recall', desc: 'Assemble token-budgeted memory context', usage: '<query>' },
      { name: 'prune', desc: 'Archive old/low-importance observations/facts', usage: '[days]' },
      { name: 'compact', desc: 'Compact deprecated JSONL records to archive' },
    ],
  },
  {
    name: 'ontology', group: 'skills & memory',
    summary: 'Inspect the ontology knowledge graph (entities / relations / events)',
    usage: '<subcommand> [options]',
    subcommands: [
      { name: 'stats', desc: 'Show entity/relation/event counts' },
      { name: 'entities', desc: 'List entities', usage: '[--type T] [--json]' },
      { name: 'relations', desc: 'List relations', usage: '[--json]' },
      { name: 'events', desc: 'List events timeline', usage: '[--limit N] [--json]' },
      { name: 'neighbors', desc: 'List neighbors of an entity', usage: '<name>' },
      { name: 'query', desc: 'Search ontology entities/relations by text', usage: '<query>' },
    ],
  },
  {
    name: 'vault', group: 'skills & memory',
    summary: 'Manage the local encrypted credential vault (used by browser_vault)',
    usage: '<subcommand>',
    subcommands: [
      { name: 'list', aliases: ['ls'], desc: 'List saved handles/metadata (never secrets)', usage: '[--json]' },
      { name: 'add', desc: 'Add a login entry (prompts for username/password, hidden input)', usage: 'login <handle> --origin <url> [--username U] [--totp-secret S]' },
      { name: 'remove', aliases: ['rm', 'delete'], desc: 'Remove an entry', usage: '<handle>' },
      { name: 'key', desc: 'Show where the local vault key is stored' },
      { name: 'sources', desc: 'Show detected credential sources' },
      { name: 'status', desc: 'Show vault entry count' },
    ],
  },
  {
    name: 'journey', aliases: ['learning'], group: 'skills & memory',
    summary: 'Timeline of learned skills + memories over time',
    usage: '[--days N]',
  },
  {
    name: 'config', group: 'config & customization',
    summary: 'View and edit configuration',
    usage: '<subcommand>',
    subcommands: [
      { name: 'get', desc: 'Get a dotted key', usage: '<key>' },
      { name: 'set', desc: 'Set a dotted key (JSON-parsed values; comments preserved)', usage: '<key> <value>' },
      { name: 'unset', desc: 'Remove a dotted key', usage: '<key>' },
      { name: 'show', desc: 'Show the full config.yaml' },
      { name: 'path', desc: 'Print config.yaml path' },
      { name: 'migrate', desc: 'Add missing default sections to config.yaml' },
    ],
  },
  {
    name: 'locale', group: 'config & customization',
    summary: 'Get or set the UI language', usage: '[zh|en]',
  },
  {
    name: 'model', group: 'config & customization',
    summary: 'Select / show the default model and provider',
    usage: '[model] [options]',
    options: [
      { flag: '--list', desc: 'list available providers and models from config' },
      { flag: '--provider', arg: '<name>', desc: 'set model.provider' },
      { flag: '--model', aliases: ['-m'], arg: '<name>', desc: 'set model.model' },
      { flag: '--base-url', arg: '<url>', desc: 'set model.base_url' },
      { flag: '--reasoning', arg: '<level>', desc: 'set model.reasoning_effort' },
    ],
  },
  {
    name: 'fallback', group: 'config & customization',
    summary: 'Manage fallback providers (tried when the primary model fails)',
    usage: '<subcommand>',
    subcommands: [
      { name: 'list', aliases: ['ls'], desc: 'Show providers and fallback chains' },
      { name: 'add', desc: 'Append a fallback provider entry', usage: '<provider> [model]' },
      { name: 'remove', aliases: ['rm'], desc: 'Remove a fallback entry by index', usage: '<index>' },
      { name: 'clear', desc: 'Clear the fallback chain' },
      { name: 'test', desc: 'Show effective fallback resolution' },
    ],
  },
  {
    name: 'skin', group: 'config & customization',
    summary: 'List, switch, and validate themes (built-in + ~/.deapth/themes)',
    usage: '<subcommand>',
    subcommands: [
      { name: 'list', aliases: ['ls'], desc: 'List available theme presets (built-in + user themes)' },
      { name: 'use', desc: 'Set theme.preset in config.yaml', usage: '<preset|user-theme>' },
      { name: 'init', desc: 'Write/refresh built-in theme templates under ~/.deapth/themes/ (--force to overwrite)', usage: '[--force]' },
      { name: 'validate', desc: 'Validate a theme preset or user theme file', usage: '[name]' },
    ],
  },
  {
    name: 'profile', group: 'config & customization',
    summary: 'Manage profiles — multiple isolated deapth instances',
    usage: '<subcommand>',
    subcommands: [
      { name: 'list', aliases: ['ls'], desc: 'List all profiles (active marked)' },
      { name: 'use', desc: 'Set sticky default profile (use "default" for main home)', usage: '<name>' },
      { name: 'create', desc: 'Create a new profile (--clone-from / --isolated [--isolated-root] / --with-memories / --with-model-keys)', usage: '<name> [options]' },
      { name: 'delete', desc: 'Delete a profile (asks confirmation; --yes for non-TTY/scripts)', usage: '<name> [--yes]' },
      { name: 'show', desc: 'Show profile details and paths', usage: '<name>' },
      { name: 'describe', desc: 'Read or set a profile description', usage: '<name> [desc]' },
      { name: 'rename', desc: 'Rename a profile', usage: '<old> <new>' },
      { name: 'export', desc: 'Export a profile skeleton template zip (strips credentials/memories/sessions)', usage: '<name> [out.zip]' },
      { name: 'import', desc: 'Import a profile from a template zip (manifest/version/strip validated)', usage: '<name> <archive.zip> [--isolated [--isolated-root <dir>]]' },
    ],
  },
  {
    name: 'workspace', group: 'config & customization',
    summary: 'Manage workspaces in the current profile (default/www/project-bound)',
    usage: '<subcommand>',
    subcommands: [
      { name: 'list', aliases: ['ls'], desc: 'List workspaces (default/last-active marked)', usage: '[--json]' },
      { name: 'new', desc: 'Create a workspace (optional real project directory binding)', usage: '<id> [--project <dir>] [--title <title>]' },
      { name: 'use', desc: 'Set last-active workspace', usage: '<id>' },
      { name: 'show', desc: 'Show workspace details and health', usage: '<id> [--json]' },
      { name: 'rename', desc: 'Rename workspace title (path unchanged)', usage: '<id> <title>' },
      { name: 'bind-project', desc: 'Bind/change projectDir for a workspace', usage: '<id> <dir>' },
      { name: 'approval', desc: 'Show/update workspace auto-approval policy', usage: '<id> [--mode ask|workspace-auto] [--allow-commands a,b] [--deny-commands a,b] [--auto-tools a,b] [--auto-escalations true|false] [--json]' },
      { name: 'remove', aliases: ['rm', 'delete'], desc: 'Remove workspace record non-destructively (keeps files/sessions)', usage: '<id>' },
      { name: 'doctor', desc: 'Check workspace directories/project bindings', usage: '[--json]' },
    ],
  },
  {
    name: 'hooks', group: 'config & customization',
    summary: 'Inspect plugin hooks registered in this profile',
    usage: '<subcommand>',
    subcommands: [
      { name: 'list', aliases: ['ls'], desc: 'List plugin hooks', usage: '[--json]' },
      { name: 'status', desc: 'Show registered plugin hooks', usage: '[--json]' },
    ],
  },
  {
    name: 'plugins', group: 'config & customization',
    summary: 'Manage and validate plugins',
    usage: '<subcommand>',
    subcommands: [
      { name: 'list', aliases: ['ls'], desc: 'List installed plugins and runtime load status', usage: '[--json]' },
      { name: 'validate', desc: 'Validate a plugin directory', usage: '<path>' },
      { name: 'install', desc: 'Install a plugin from a local directory or git URL', usage: '<path|git-url>' },
      { name: 'remove', aliases: ['rm', 'uninstall'], desc: 'Remove a plugin', usage: '<name>' },
      { name: 'enable', desc: 'Enable a plugin', usage: '<name>' },
      { name: 'disable', desc: 'Disable a plugin', usage: '<name>' },
      { name: 'search', desc: 'Search installed plugins by name/description', usage: '[query] [--json]' },
      { name: 'info', desc: 'Show plugin manifest metadata and env requirements', usage: '<name>' },
      { name: 'update', desc: 'Update a user plugin (bundled plugins update with Deapth)', usage: '[name]' },
      { name: 'capabilities', aliases: ['caps'], desc: 'Show provider seams, availability and fallbacks', usage: '[--json]' },
      { name: 'reload', desc: 'Request hot reload of plugins in the running gateway', usage: '' },
      { name: 'web', desc: 'List/select web search and fetch providers', usage: '[--json] | use <search|fetch> <provider-id|auto>' },
    ],
  },
  {
    name: 'completion', group: 'config & customization',
    summary: 'Print shell completion script (bash, zsh, or fish)', usage: '[bash|zsh|fish]',
  },
  {
    name: 'setup', group: 'config & customization',
    summary: 'Interactive setup wizard (provider / model / API key)',
  },
  {
    name: 'auth', group: 'config & customization',
    summary: 'Inspect / clear provider credentials',
    usage: '<subcommand>',
    subcommands: [
      { name: 'status', desc: 'Show provider credential presence (masked)' },
      { name: 'logout', desc: 'Clear stored credentials for the main provider', usage: '[provider]' },
    ],
  },
  {
    name: 'cron', group: 'automation & tools',
    summary: 'Cron job management (scheduled agent / script jobs)',
    usage: '<subcommand> [options]',
    subcommands: [
      { name: 'list', aliases: ['ls'], desc: 'List scheduled jobs', usage: '[--json]' },
      { name: 'status', desc: 'Scheduler status (total/enabled/running + stage)' },
      { name: 'add', aliases: ['create'], desc: 'Create a scheduled job', usage: '<schedule> <prompt...> [--name X] [--deliver local|origin] [--timezone TZ] [--no-agent --script "CMD"]' },
      { name: 'edit', aliases: ['update'], desc: 'Edit a job', usage: '<job> [--name X] [--prompt P] [--schedule S] [--deliver D] [--timezone TZ]' },
      { name: 'pause', desc: 'Pause a job', usage: '<job>' },
      { name: 'resume', desc: 'Resume a paused job', usage: '<job>' },
      { name: 'run', desc: 'Run a job immediately (foreground; --background to detach)', usage: '<job> [--background|-b]' },
      { name: 'cancel', aliases: ['stop'], desc: 'Cancel a running job / clear stale running state', usage: '<job>' },
      { name: 'remove', aliases: ['rm', 'delete'], desc: 'Remove a job', usage: '<job>' },
      { name: 'history', aliases: ['runs'], desc: 'Show execution attempts', usage: '[job] [--limit N]' },
    ],
  },
  {
    name: 'mcp', group: 'automation & tools',
    summary: 'Manage MCP server connections',
    usage: '<subcommand>',
    subcommands: [
      { name: 'list', aliases: ['ls'], desc: 'List configured MCP servers' },
      { name: 'get', alias: undefined, aliases: ['show'], desc: 'Show details for an MCP server', usage: '<name>' },
      { name: 'install', aliases: ['add'], desc: 'Install/add an MCP server (http url or command)', usage: '<name> <url|command> [args...]' },
      { name: 'remove', aliases: ['rm'], desc: 'Remove an MCP server', usage: '<name>' },
      { name: 'test', desc: 'Probe an MCP server connection', usage: '<name>' },
      { name: 'enable', desc: 'Enable a configured MCP server', usage: '<name>' },
      { name: 'disable', desc: 'Disable a configured MCP server', usage: '<name>' },
      { name: 'login', aliases: ['authorize', 'reauth'], desc: 'Authenticate an OAuth MCP server', usage: '<name>' },
      { name: 'logout', desc: 'Clear stored OAuth tokens without removing config', usage: '<name>' },
    ] as SubSpec[],
  },
  {
    name: 'approvals', group: 'automation & tools',
    summary: 'Inspect and resolve pending approvals (cross-process via IPC)',
    usage: '<subcommand>',
    subcommands: [
      { name: 'pending', desc: 'List pending approval requests (all sessions)' },
      { name: 'approve', desc: 'Approve a pending request once (or all/session/always)', usage: '<id> [--choice once|session|always|all]' },
      { name: 'deny', desc: 'Deny a pending request', usage: '<id>' },
      { name: 'test', desc: 'Dry-run the approval verdict for a command (never executes it)', usage: '<command...>' },
    ],
  },
  {
    name: 'sandbox', group: 'automation & tools',
    summary: 'Show workspace root and sandbox policy (read-only / workspace-write / danger-full-access)',
    usage: '[status]',
    subcommands: [
      { name: 'status', desc: 'Show effective global sandbox policy and platform runner availability' },
    ],
    options: [
      { flag: '--json', desc: 'print machine-readable JSON' },
    ],
  },
  {
    name: 'tools', group: 'automation & tools',
    summary: 'Configure which tools are enabled',
    usage: '<subcommand>',
    subcommands: [
      { name: 'list', aliases: ['ls'], desc: 'Show all tools and enabled/disabled status', usage: '[--summary] [--json]' },
      { name: 'disable', desc: 'Disable tools/toolsets (persisted to config.yaml)', usage: '<name...>' },
      { name: 'enable', desc: 'Enable tools/toolsets (persisted to config.yaml)', usage: '<name...>' },
    ],
  },
  {
    name: 'clipboard', group: 'automation & tools',
    summary: "Read this machine's clipboard (device-local)",
    usage: '[text|image]',
  },
  {
    name: 'worktree', group: 'automation & tools',
    summary: 'Audit and reclaim accumulated git worktrees',
    usage: '<subcommand>',
    subcommands: [
      { name: 'list', aliases: ['ls'], desc: 'List git worktrees', usage: '[--json]' },
      { name: 'audit', desc: 'Audit worktrees (list + stale/merged report)' },
      { name: 'remove', aliases: ['rm'], desc: 'Remove a worktree', usage: '<path>' },
    ],
  },
  {
    name: 'status', group: 'observe & maintain',
    summary: 'Show status of all components',
    usage: '[--full] [--json]',
  },
  {
    name: 'doctor', group: 'observe & maintain',
    summary: 'Check configuration, profile/workspace health and dependencies',
    usage: '[--fix] [--live] [--json]',
  },
  {
    name: 'cleanup', group: 'observe & maintain',
    summary: 'List/clean legacy pre-release data (dry-run by default; --legacy --yes to delete)',
    usage: '[--legacy] [--yes] [--json]',
  },
  {
    name: 'logs', group: 'observe & maintain',
    summary: 'View and filter log files',
    usage: '[log-name] [options]',
    options: [
      { flag: '--lines', aliases: ['-n'], arg: '<N>', desc: 'number of lines (default 50)' },
      { flag: '--follow', aliases: ['-f'], desc: 'follow the log in real time' },
      { flag: '--level', arg: '<LEVEL>', desc: 'filter by level (ERROR/WARN/INFO/DEBUG)' },
      { flag: '--session', arg: '<ID>', desc: 'filter lines mentioning a session id' },
    ],
  },
  {
    name: 'usage', group: 'observe & maintain',
    summary: 'Show token usage stats (local sessions)',
    usage: '[--session <id>] [--json]',
  },
  {
    name: 'insights', group: 'observe & maintain',
    summary: 'Show usage insights and analytics',
    usage: '[--days N] [--json]',
  },
  {
    name: 'monitoring', group: 'observe & maintain',
    summary: 'Inspect gateway monitoring (health & diagnostics export)',
    usage: '<subcommand>',
    subcommands: [
      { name: 'status', desc: 'Show monitoring settings, export state, and redaction posture' },
      { name: 'export', desc: 'Export diagnostics summary (redacted JSON)' },
    ],
  },
  {
    name: 'security', group: 'observe & maintain',
    summary: 'Supply-chain audit for plugins and MCP servers',
    usage: '<subcommand>',
    subcommands: [
      { name: 'audit', desc: 'Run a one-shot supply-chain audit', usage: '[--json]' },
    ],
  },
  {
    name: 'backup', group: 'observe & maintain',
    summary: 'Back up deapth home directory to a zip file',
    usage: '[out.zip] [options]',
    options: [
      { flag: '--output', aliases: ['-o'], arg: '<path>', desc: 'output zip path' },
      { flag: '--quick', aliases: ['-q'], desc: 'quick snapshot: only critical state files (config, memories, skills)' },
      { flag: '--label', aliases: ['-l'], arg: '<label>', desc: 'label for the snapshot (used with --quick)' },
      { flag: '--keep', aliases: ['-k'], arg: '<N>', desc: 'after a full backup, keep only the N newest deapth-backup zips' },
    ],
  },
  {
    name: 'import', group: 'observe & maintain',
    summary: 'Restore an deapth backup from a zip file',
    usage: '<backup.zip>',
  },
  {
    name: 'checkpoints', group: 'observe & maintain',
    summary: 'Inspect / prune / clear ~/.deapth/checkpoints/',
    usage: '<subcommand>',
    subcommands: [
      { name: 'status', desc: 'Show total size, project count, and per-project breakdown' },
      { name: 'list', aliases: ['ls'], desc: "Alias for 'status'" },
      { name: 'prune', desc: 'Delete orphan/stale checkpoints and GC the store', usage: '[--keep-days N]' },
      { name: 'clear', desc: 'Delete the entire checkpoint base (all /rollback history)' },
    ],
  },
  {
    name: 'dump', group: 'observe & maintain',
    summary: 'Dump setup summary for support/debugging (redacted)',
    usage: '[--json]',
  },
  {
    name: 'prompt-size', group: 'observe & maintain',
    summary: 'Show a byte breakdown of the system prompt + tool schemas',
    usage: '[--cwd DIR] [--json]',
  },
  {
    name: 'console', group: 'observe & maintain',
    summary: 'Open the safe command console',
  },
  {
    name: 'gateway', group: 'gateway & serving',
    summary: 'Gateway management (run / status / attach / stop)',
    usage: '<subcommand>',
    subcommands: [
      { name: 'run', desc: 'Run the WebSocket gateway in foreground', usage: '[--port N] [--host H]' },
      { name: 'start', desc: 'Start the gateway in background (detached; logs in ~/.deapth/logs/deapth-gateway.console.log (+ structured deapth-gateway.log))', usage: '[--port N] [--host H]' },
      { name: 'restart', desc: 'Stop and start the background gateway', usage: '[--port N] [--host H]' },
      { name: 'logs', desc: 'Show recent background gateway log lines', usage: '[-n N]' },
      { name: 'service', desc: 'Install/uninstall/status OS user service (launchd on macOS, systemd --user on Linux)', usage: '<install|uninstall|status>' },
      { name: 'status', desc: 'Show running gateway (runtime.json + pid check)', usage: '[--json]' },
      { name: 'attach', desc: 'Print attach info (url/protocols) for the running gateway', usage: '[--json]' },
      { name: 'stop', desc: 'Stop the running local gateway', usage: '[--json]' },
    ],
  },
  {
    name: 'serve', group: 'gateway & serving',
    summary: 'Start the deapth backend server (headless WebSocket gateway)',
    usage: '[--port N] [--host H]',
  },
  {
    name: 'acp', group: 'gateway & serving',
    summary: 'Run Deapth as an ACP (Agent Client Protocol) server over stdio',
    usage: '[--profile NAME] [--workspace NAME]',
    description: 'Exposes Deapth as an Agent Client Protocol agent over NDJSON JSON-RPC stdio for IDE / external clients. stdout carries protocol frames only.',
  },
  {
    name: 'pause', group: 'gateway & serving',
    summary: 'Emergency stop: pause cron dispatch and refuse new gateway turns',
    usage: '[--reason REASON]',
  },
  {
    name: 'resume', group: 'gateway & serving',
    summary: 'Lift the emergency stop set by `deapth pause`',
  },
  {
    name: 'help', group: 'help', summary: 'Show help for a command (or a subcommand)', usage: '[command] [subcommand]',
  },
  { name: 'version', group: 'help', summary: 'Print version and exit' },

  {
    name: 'computer-use', aliases: ['computeruse'], group: 'install & maintenance',
    summary: 'Manage Computer Use driver (cua-driver): install, status, doctor, permissions',
    usage: '<subcommand>',
    subcommands: [
      { name: 'install', aliases: ['repair'], desc: 'Install or repair cua-driver into ~/.deapth/runtime/cua-driver', usage: '[--upgrade] [--cn] [--url URL]' },
      { name: 'status', desc: 'Show cua-driver path/version/readiness and guidance', usage: '[--json]' },
      { name: 'doctor', desc: "Run cua-driver's doctor health check matrix", usage: '[--json] [--include CHECK] [--skip CHECK]' },
      { name: 'permissions', aliases: ['perms'], desc: 'Check or grant macOS Accessibility + Screen Recording', usage: 'status [--json] | grant' },
      { name: 'skip', desc: 'Remember to skip auto-install/refresh of cua-driver', usage: '' },
      { name: 'autostart', desc: 'Windows opt-in logon task (cua-driver-serve): status|sync|enable|disable', usage: 'status [--json] | sync | enable | disable' },
    ],
    examples: ['deapth computer-use install', 'deapth computer-use status', 'deapth computer-use doctor', 'deapth computer-use permissions grant'],
  },
  {
    name: 'install', group: 'install & maintenance',
    summary: 'Install/repair local Deapth runtime (config, launchers, optional local desktop build)',
    usage: '[--no-launcher] [--desktop] [--cn]',
    options: [
      { flag: '--no-launcher', desc: 'do not write ~/.deapth/bin/deapth launcher scripts' },
      { flag: '--desktop', desc: 'also build and install Deapth Desktop locally (no Developer ID needed)' },
      { flag: '--cn', desc: 'use China mirrors (npm/Electron/electron-builder binaries)' },
      { flag: '--global', desc: 'force official npm registry' },
    ],
    examples: ['deapth install', 'deapth install --desktop', 'deapth install --desktop --cn', 'deapth install --skip-computer-use'],
  },
  {
    name: 'update', group: 'install & maintenance',
    summary: 'Update a git checkout (git pull, pnpm install/build, config migrate, rebuild local desktop if installed)',
    usage: '[--check] [--desktop] [--no-desktop] [--cn]',
    options: [
      { flag: '--check', desc: 'fetch and show git status without rebuilding' },
      { flag: '--desktop', desc: 'also rebuild Deapth Desktop after updating' },
      { flag: '--no-desktop', desc: 'skip desktop rebuild even if a local desktop install is detected' },
      { flag: '--cn', desc: 'use China mirrors for pnpm/Electron/electron-builder' },
    ],
    examples: ['deapth update', 'deapth update --cn', 'deapth update --desktop'],
  },
  {
    name: 'uninstall', group: 'install & maintenance',
    summary: 'Remove Deapth launchers; keep user data by default, --purge --yes deletes DEAPTH_HOME',
    usage: '[--purge --yes] [--dry-run]',
    options: [{ flag: '--purge', desc: 'also delete ~/.deapth (config, sessions, memory, logs)' }, { flag: '--yes', desc: 'confirm destructive purge' }, { flag: '--dry-run', desc: 'print actions only' }],
  },
  {
    name: 'migrate', group: 'install & maintenance',
    summary: 'Migrate/initialize ~/.deapth config.yaml and runtime directories',
    usage: '[--json]',
  },
  {
    name: 'repair', group: 'install & maintenance',
    summary: 'Repair config defaults, malformed sessions, and doctor --fix checks',
    usage: '[--check-only] [--no-backup]',
  },
  {
    name: 'gui', aliases: ['desktop'], group: 'install & maintenance',
    summary: 'Launch Deapth Desktop (apps/deapth-gui, Electron)',
    usage: '[--dev]',
    options: [{ flag: '--dev', desc: 'run renderer dev server via pnpm gui:dev' }],
    examples: ['deapth gui', 'deapth gui --dev'],
  },
]

export function findCommand(name: string): CommandSpec | undefined {
  const key = name.toLowerCase()
  return COMMANDS.find((c) => c.name === key || (c.aliases ?? []).includes(key))
}

export function findSubcommand(cmd: CommandSpec, name?: string): SubSpec | undefined {
  if (!name) return undefined
  const key = name.toLowerCase()
  return (cmd.subcommands ?? []).find((s) => s.name === key || (s.aliases ?? []).includes(key))
}

export function renderOptions(options: OptionSpec[] | undefined): string[] {
  if (!options || !options.length) return []
  const lines = ['Options:']
  for (const o of options) {
    const aliases = o.aliases?.length ? `, ${o.aliases.join(', ')}` : ''
    const head = `${o.flag}${aliases}${o.arg ? ` ${o.arg}` : ''}`
    lines.push(`  ${head.padEnd(34)} ${o.desc}`)
  }
  return lines
}

export function renderCommandHelp(cmd: CommandSpec, subName?: string): string {
  const out: string[] = []
  const sub = findSubcommand(cmd, subName)
  if (subName && !sub && cmd.subcommands?.length) {
    out.push(`usage: deapth ${cmd.name} <subcommand> [options]`)
    out.push('')
    out.push(`deapth ${cmd.name}: unknown subcommand '${subName}'`)
    out.push('')
    out.push('Subcommands:')
    for (const s of cmd.subcommands) out.push(`  ${s.name.padEnd(14)} ${s.desc}`)
    return out.join('\n') + '\n'
  }
  if (sub) {
    out.push(`usage: deapth ${cmd.name} ${sub.name}${sub.usage ? ` ${sub.usage}` : ''}`)
    out.push('')
    out.push(sub.desc)
    if (sub.options?.length) out.push('', ...renderOptions(sub.options))
    if (sub.examples?.length) {
      out.push('', 'Examples:')
      for (const e of sub.examples) out.push(`  ${e}`)
    }
    return out.join('\n') + '\n'
  }
  const usage = cmd.usage ? ` ${cmd.usage}` : ''
  out.push(`usage: deapth ${cmd.name}${usage}`)
  out.push('')
  if (cmd.summary) out.push(cmd.summary)
  if (cmd.description) out.push('', cmd.description)
  if (cmd.subcommands?.length) {
    out.push('', 'Subcommands:')
    for (const s of cmd.subcommands) {
      const a = s.aliases?.length ? ` (${s.aliases.join(', ')})` : ''
      out.push(`  ${s.name.padEnd(14)} ${s.desc}${a}`)
    }
  }
  if (cmd.options?.length) out.push('', ...renderOptions(cmd.options))
  if (cmd.examples?.length) {
    out.push('', 'Examples:')
    for (const e of cmd.examples) out.push(`  ${e}`)
  }
  return out.join('\n') + '\n'
}

const GROUP_ORDER = [
  'chat & sessions',
  'config & customization',
  'skills & memory',
  'automation & tools',
  'observe & maintain',
  'gateway & serving',
]

export function groupedCommands(): Array<{ name: string; commands: CommandSpec[] }> {
  const groups: Array<{ name: string; commands: CommandSpec[] }> = []
  for (const g of GROUP_ORDER) {
    const commands = COMMANDS.filter((c) => c.group === g && c.name !== 'help' && c.name !== 'version')
    if (commands.length) groups.push({ name: g, commands })
  }
  return groups
}
