/** English dictionary — source of truth for message keys. */

export const en = {
  // ── CLI ────────────────────────────────────────────────────────────────────
  'cli.help': `deapth — CLI for the deapth agent

Usage:
  deapth                          interactive chat (default)
  deapth chat [--session <id>]    interactive chat REPL
  deapth run "<prompt>"           one-shot chat, stream to stdout
  deapth tui | deapth --tui         launch the terminal UI (React + Ink)

  deapth sessions list            list sessions
  deapth sessions resume <id>     resume a session and continue chatting
  deapth sessions rename <id> <title>   set a session's display name
  deapth sessions export <id> [out]     export a session (header + events) as JSON
  deapth sessions optimize        rebuild FTS index from jsonl truth
  deapth sessions repair [--check-only]  scan/fix corrupt jsonl lines

  deapth skills list              list skills
  deapth skills view <name>       print a skill's SKILL.md
  deapth skills manage '<json>'   call the skill_manage tool

  deapth config get <key>         read a config value (dotted path)
  deapth config set <key> <value> write a config value
  deapth config show              print the whole config.yaml
  deapth config path              print the config.yaml path
  deapth config migrate           fill in missing default sections
  deapth locale [zh|en]           get or set the UI language (i18n.locale)

  deapth cron list                list cron jobs
  deapth cron status              cron job status summary
  deapth cron pause <job>         pause a job
  deapth cron resume <job>        resume a job
  deapth cron run <job>           trigger a job immediately

  deapth memory get <target>      read MEMORY.md / USER.md (target: memory|user)
  deapth memory set <target> <text>  overwrite MEMORY.md / USER.md

  deapth approvals pending        list pending approvals
  deapth approvals approve <id>   approve a pending request
  deapth approvals deny <id>      deny a pending request

  deapth mcp list                 list MCP servers
  deapth mcp install <name> <url|command>  install an MCP server
  deapth mcp remove <name>        remove an MCP server

  deapth curator status           merge candidates + archived skills

  deapth doctor                   boot all services + health check
  deapth logs                     list ~/.deapth/logs and tail the latest
  deapth status                   kernel status summary
  deapth model                    current model (provider/model)
  deapth tools                    list registered tools
  deapth usage [--session <id>]   session token stats

  deapth --version                print version
  deapth --help                   this help
`,
  'cli.unknownCommand': 'unknown command: {cmd}',
  'cli.chatBanner': 'deapth — interactive chat',
  'cli.chatHint': 'type /help for commands, /exit to quit',
  'cli.replHelp': [
    '  /exit, /quit     quit',
    '  /<skill> <args>  invoke a skill',
    '  <text>           chat with the agent',
    '',
  ].join('\n'),
  'cli.replNoApproval': '(no pending approval)',
  'cli.approvalTitle': '⚠️  Approval required',
  'cli.approvalDesc': 'description',
  'cli.approvalCmd': 'command',
  'cli.approvalPrompt': 'reply',
  'cli.autoDenied': 'approval required ({desc}) — auto-denied (non-interactive)',
  'cli.resumedSession': 'resumed session {id}',
  'cli.noSessions': 'no sessions',
  'cli.localeSet': 'locale set to {locale}',
  'cli.localeCurrent': 'locale: {locale}',
  'cli.localeUsage': 'usage: deapth locale <zh|en>',
  'cli.configSet': 'set {key}',
  'cli.configUpdated': 'Configuration updated (added: {added}).',
  'cli.configUpToDate': 'Configuration is up to date.',

  // ── TUI ────────────────────────────────────────────────────────────────────
  'tui.bannerTagline': 'agentic terminal',
  'tui.conn.error': 'error',
  'tui.conn.connecting': 'connecting…',
  'tui.conn.connected': 'connected',
  'tui.conn.offline': 'offline',
  'tui.streaming': 'streaming',
  'tui.busy': '(busy…)',
  'tui.help': [
    '/help              show this help',
    '/sessions          list & resume sessions',
    '/skills            list skills',
    '/compress          compact context',
    '/learn <req>       learn a skill from a request',
    '/<skill> <args>    invoke a skill',
    '/exit, /quit       quit',
    '<text>             chat with the agent',
  ].join('\n'),
  'tui.sessionsTitle': 'sessions',
  'tui.sessionsEmpty': '(no sessions yet) — chat first, then /sessions · esc to go back',
  'tui.sessionsHint': '↑/↓ select · enter resume · esc back',
  'tui.events': 'events',
  'tui.approvalTitle': '⚠  approval required',
  'tui.approveOnce': '[1] approve once',
  'tui.approveSession': '[2] approve session',
  'tui.approveAlways': '[3] approve always',
  'tui.deny': '[4] deny',
  'tui.thinkingLabel': '🧠 thinking ({chars} chars · {tok} tok) · ctrl+t to {action}',
  'tui.thinkingFold': 'fold',
  'tui.thinkingUnfold': 'unfold',
  'tui.usage.ttft': '⏱ first tok {ttft}',
  'tui.usage.in': 'in {in}',
  'tui.usage.out': 'out {out}',
  'tui.usage.cache': 'cache {cache}',
  'tui.requiresTty': 'deapth --tui requires a terminal (TTY)',
  'tui.noApproval': '(no pending approval)',
  'tui.resumeUsage': 'usage: /resume <session-id>',
  'tui.resumedSession': 'resumed session {id}',
  'tui.resumedMock': 'resumed session {id} (mock)',
  'tui.slashNotConnected': '(mock mode: slash not connected)',
  'cli.cleanupDryRun': 'dry-run: nothing deleted. Add --yes to confirm; registered workspaces, current sessions and unexpired caches are left untouched.',
  'gw.side.process_done': '[background process finished]',
  'gw.side.subagent_done': '[background subagent finished]',
  'gw.side.task_done': '[background task finished]',
  'gw.side.failed': '[failed] {error}',
  'gw.side.cancelled': '[cancelled]',
  'gw.sandbox.usage': 'Usage: /sandbox [status | read-only | workspace-write | danger-full-access]\nCurrent mode and workspace roots: `deapth sandbox status`',
} as const
