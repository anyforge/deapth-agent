/**
 * deapth CLI entry: parse argv → dispatch subcommands.
 * Help is driven by registry.ts (`deapth --help` / `deapth <cmd> --help` / `deapth <cmd> <sub> --help` / unknown-subcommand hint),
 * conversation commands support Hermes-style flags (see flags.ts); other commands see registry.ts.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { configDelete, configGet, configMigrate, configPath, configSet, configShow } from './config.ts'
import { chatCommand, runCommand, sessionsListCommand, sessionsResumeCommand } from './chat.ts'
import {
  cronListCommand,
  cronStatusCommand,
  cronPauseCommand,
  cronResumeCommand,
  cronRunCommand,
  cronAddCommand,
  cronEditCommand,
  cronRemoveCommand,
  cronHistoryCommand,
  cronCancelCommand,
  skillsManageCommand,
  sessionsRenameCommand,
  sessionsExportCommand,
  sessionsOptimizeCommand,
  sessionsRepairCommand,
  doctorCommand,
  statusCommand,
  usageCommand,
} from './admin.ts'
import { sessionsDeleteCommand, sessionsPruneCommand, approvalsCommand, mcpCommandNew, monitoringCommandNew, securityCommandNew } from './misc-cli.ts'
import { sandboxCommand } from './system-cli.ts'
import { skillsCommand, bundlesCommand, curatorCommand } from './skills-cli.ts'
import { memoryCommand, ontologyCommand, journeyCommand } from './memory-cli.ts'
import {
  gatewayCommand,
  serveCommand,
  pauseCommand,
  resumeCommand,
  setupCommand,
  authCommand,
  dumpCommand,
  promptSizeCommand,
  importCommand,
  vaultCommand,
  checkpointsCommandNew,
  profileCommandNew,
  workspaceCommandNew,
  cleanupCommand,
  skinCommandNew,
  modelCommandNew,
  fallbackCommandNew,
  toolsCommandNew,
  pluginsCommandNew,
  hooksCommandNew,
  logsCommandNew,
  backupCommandNew,
} from './system-cli.ts'
import { findRepoRoot } from './gateway.ts'
import { brandBanner } from './brand.ts'
import { buildProgram } from './cli-program.ts'
import { applyProfileSelection, applyWorkspaceSelection, extractLaunchFlags } from './launch.ts'
import { boot } from '@deapth/app-boot'
import { pluginCliCommands, renderPluginCommandsHelp } from './plugin-command-catalog.ts'
import { CommanderError } from 'commander'
import { COMMANDS, findCommand, renderCommandHelp } from './registry.ts'
import { t, currentLocale, reloadI18n } from './i18n.ts'
import { appLogger } from '@deapth/shared/logging'
import { ensureRuntimePath } from '@deapth/shared/runtime-env'
import { dim } from './term.ts'
import { consoleCommand, clipboardCommand, worktreeCommand, insightsCommand } from './manage.ts'
import { installCommand, updateCommand, uninstallCommand, migrateCommand, repairCommand, guiCommand } from './lifecycle.ts'
import { computerUseCommand } from './computer-use.ts'

/** `deapth acp`: run Deapth as an ACP (Agent Client Protocol) stdio server; stdout carries only protocol frames. */
async function acpCommand(args: string[]): Promise<number> {
  process.env.DEAPTH_APP = 'deapth-acp'
  const acpLog = appLogger('deapth-acp')
  if (args.includes('--help') || args.includes('-h')) {
    process.stderr.write(usageError('acp') === 2 ? 'usage: deapth acp [--profile NAME] [--workspace NAME]\n' : '')
    return 0
  }
  let flags
  try {
    flags = extractLaunchFlags(args)
    applyProfileSelection(flags.profile ?? process.env.DEAPTH_PROFILE)
    if (flags.workspace) await applyWorkspaceSelection(flags.workspace)
  } catch (e) {
    err((e as Error)?.message ?? String(e))
    return 1
  }
  // The boot phase may write logs/hints to stdout; temporarily redirect all of it to stderr, restore protocol output after boot
  const origWrite = process.stdout.write.bind(process.stdout)
  const redirect = (chunk: any, encoding?: any, cb?: any) => (process.stderr.write as any)(chunk, encoding, cb)
  ;(process.stdout as any).write = redirect
  let ctx: any
  try {
    ctx = await boot()
  } catch (e) {
    ;(process.stdout as any).write = origWrite
    err(`acp boot failed: ${(e as Error)?.message ?? String(e)}`)
    return 1
  } finally {
    ;(process.stdout as any).write = origWrite
  }
  try {
    if (!ctx?.acpServer?.serve) { err('acpServer service unavailable'); return 1 }
    acpLog.info('acp.serve_start', { component: 'acp' })
    await ctx.acpServer.serve()
    acpLog.info('acp.serve_end', { component: 'acp' })
    return 0
  } catch (e) {
    acpLog.error('acp.failed', { component: 'acp' }, e)
    err(`acp failed: ${(e as Error)?.message ?? String(e)}`)
    return 1
  } finally {
    try { await ctx?.fiber?.dispose?.() } catch { /* ignore */ }
  }
}

export const VERSION = '1.0.5'
const isInteractiveTTY = (): boolean => Boolean(process.stdin.isTTY && process.stdout.isTTY)
/** Whether interactive chat args go to the unified TUI: TTY + no explicit --cli + no oneshot/quiet/format/query non-interactive flags. */
const CLI_ONLY_CHAT_FLAGS = new Set(['-q', '--query', '--query-file', '--oneshot', '-Q', '--quiet', '--format'])
const chatWantsTui = (args: readonly string[]): boolean => {
  if (!isInteractiveTTY() || args.includes('--cli')) return false
  if (args.includes('--tui') || args.includes('--native')) return true
  return !args.some((a) => CLI_ONLY_CHAT_FLAGS.has(a.split('=')[0]!))
}
const { program, commands: commandMap } = buildProgram(VERSION)

function fullHelp(): string { return program.helpInformation().trimEnd() + '\n' + renderPluginCommandsHelp() }

function err(msg: string): void {
  process.stderr.write(`deapth: ${msg}\n`)
  try { appLogger('deapth-cli').warn('cli.error', { component: 'cli', message: msg }) } catch { /* ignore */ }
}

function usageError(cmd: string, sub?: string): number {
  const spec = findCommand(cmd)
  if (spec) process.stderr.write(renderCommandHelp(spec, sub))
  else process.stderr.write(`usage: deapth ${cmd}${sub ? ` ${sub}` : ''}\n`)
  return 2
}

/** `deapth tui` / `deapth --tui`: spawn the TUI entry (apps/deapth-tui), inheriting stdio; validate and apply --profile/--workspace. */
async function tuiCommand(args: string[]): Promise<number> {
  let rest = args
  try {
    const flags = extractLaunchFlags(args)
    rest = flags.rest.filter((a) => a !== '--tui' && a !== '--native')
    applyProfileSelection(flags.profile ?? process.env.DEAPTH_PROFILE)
    const wsArg = flags.workspace ?? process.env.DEAPTH_WORKSPACE?.trim()
    if (wsArg) await applyWorkspaceSelection(wsArg)
  } catch (e) {
    err((e as Error)?.message ?? String(e))
    return 1
  }
  const tuiBin = join(findRepoRoot(), 'apps', 'deapth-tui', 'bin', 'deapth-tui.mjs')
  if (!existsSync(tuiBin)) {
    err(`TUI not found at ${tuiBin} — build it first (pnpm build)`)
    return 1
  }
  const child = spawn(process.execPath, [tuiBin, ...rest], { stdio: 'inherit', env: process.env })
  return new Promise<number>((resolve) => {
    child.on('exit', (code) => resolve(code ?? 0))
    child.on('error', () => resolve(1))
  })
}

/** Registry-driven shell completion (commands + subcommands + options). */
function printCompletion(shell: string): number {
  if (!['bash', 'zsh', 'fish'].includes(shell)) {
    err(`unknown shell '${shell}' (choose bash, zsh, or fish)`)
    return 2
  }
  const pluginCmds = pluginCliCommands().map((c) => c.name)
  const cmds = [...COMMANDS.map((c) => c.name), ...pluginCmds]
  const subs = Object.fromEntries(COMMANDS.map((c) => [c.name, (c.subcommands ?? []).map((s) => s.name)]))
  const opts = Object.fromEntries(COMMANDS.map((c) => [c.name, (c.options ?? []).map((o) => o.flag)]))
  if (shell === 'fish') {
    for (const c of COMMANDS) {
      process.stdout.write(`complete -c deapth -n '__fish_use_subcommand' -a '${c.name}' -d '${c.summary.replace(/'/g, '')}'\n`)
      for (const s of c.subcommands ?? []) process.stdout.write(`complete -c deapth -n '__fish_seen_subcommand_from ${c.name}' -a '${s.name}' -d '${s.desc.replace(/'/g, '')}'\n`)
      for (const o of c.options ?? []) process.stdout.write(`complete -c deapth -n '__fish_seen_subcommand_from ${c.name}' -l '${o.flag.replace(/^--/, '')}'\n`)
    }
    for (const pc of pluginCliCommands()) process.stdout.write(`complete -c deapth -n '__fish_use_subcommand' -a '${pc.name}' -d '${pc.description.replace(/'/g, '')}'\n`)
    return 0
  }
  if (shell === 'zsh') {
    process.stdout.write(`#compdef deapth\n_deapth() {\n  local -a cmds\n  cmds=(${cmds.map((c) => `'${c}'`).join(' ')})\n  if (( CURRENT == 2 )); then\n    _describe 'command' cmds\n    return\n  fi\n  case "$words[2]" in\n`)
    for (const c of COMMANDS) {
      if (!(c.subcommands?.length) && !(c.options?.length)) continue
      const parts: string[] = []
      if (c.subcommands?.length) parts.push(`_values '${c.name} subcommand' ${c.subcommands.map((s) => `'${s.name}:${s.desc.replace(/'/g, '')}'`).join(' ')}`)
      if (c.options?.length) parts.push(`_arguments ${c.options.map((o) => `'${o.flag}[${o.desc.replace(/[\[\]]/g, '')}]'`).join(' ')}`)
      process.stdout.write(`    ${c.name}) ${parts.join('; ')};;\n`)
    }
    process.stdout.write('  esac\n}\ncompdef _deapth deapth\n')
    return 0
  }
  process.stdout.write(`_deapth_complete() {\n  local cur="\${COMP_WORDS[COMP_CWORD]}" prev="\${COMP_WORDS[COMP_CWORD-1]}"\n  if [ "$COMP_CWORD" -eq 1 ]; then\n    COMPREPLY=( $(compgen -W "${cmds.join(' ')}" -- "$cur") )\n    return\n  fi\n  case "$prev" in\n`)
  for (const c of COMMANDS) {
    const words = [...(c.subcommands ?? []).map((s) => s.name), ...(c.options ?? []).map((o) => o.flag)].join(' ')
    if (words) process.stdout.write(`    ${c.name}) COMPREPLY=( $(compgen -W "${words}" -- "$cur") ) ;;\n`)
  }
  const subCases = Object.entries(subs).filter(([, s]) => s.length).map(([c, s]) => `    ${s.join('|')}) COMPREPLY=( $(compgen -W "${(opts[c] ?? []).join(' ')}" -- "$cur") ) ;;`).join('\n')
  if (subCases) process.stdout.write(subCases + '\n')
  process.stdout.write('    *) COMPREPLY=() ;;\n  esac\n}\ncomplete -F _deapth_complete deapth\n')
  return 0
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  ensureRuntimePath()
  const [first, ...rest] = argv

  // no args: interactive terminal starts the TUI directly; non-TTY (pipe/script) falls back to classic line/oneshot logic
  if (first === undefined) return isInteractiveTTY() ? tuiCommand([]) : chatCommand([])
  if (first === '--version' || first === '-V' || first === 'version') {
    process.stdout.write(`deapth ${VERSION}\n`)
    return 0
  }
  if (first === '--help' || first === '-h') {
    process.stdout.write(fullHelp())
    return 0
  }
  if (first === 'help') {
    const cmdName = rest[0]
    if (!cmdName) { process.stdout.write(fullHelp()); return 0 }
    if (cmdName === 'help') { process.stdout.write('deapth help [command]\n\nShow help for a command or subcommand.\n'); return 0 }
    const spec = findCommand(cmdName)
    const cmd = spec ? commandMap.get(spec.name) : undefined
    if (!spec || !cmd) {
      const pc = pluginCliCommands().find((c) => c.name === cmdName.toLowerCase())
      if (pc) { process.stdout.write(`deapth ${pc.name}\n\n${pc.description}\nusage: ${pc.usage}\n(from plugin ${pc.plugin})\n`); return 0 }
      err(`unknown command '${cmdName}'`); return 2
    }
    const subName = rest[1]
    if (subName && spec.subcommands?.length) {
      const sub = cmd.commands.find((c) => c.name() === subName || c.aliases().includes(subName))
      if (!sub) { process.stderr.write(`unknown subcommand '${subName}' for 'deapth ${spec.name}'\n` + cmd.helpInformation()); return 2 }
      process.stdout.write(sub.helpInformation())
      return 0
    }
    process.stdout.write(cmd.helpInformation())
    return 0
  }
  if (first === '--tui') return tuiCommand(rest)

  // top-level flag (no subcommand): defaults to chat (deapth -q "..." / deapth -m model / deapth --profile x ...)
  if (first.startsWith('-') && first !== '-') {
    // --profile / --workspace startup args: validate then set env; if what remains is a subcommand, continue dispatching
    let flags: { profile?: string; workspace?: string; rest: string[] } | undefined
    try { flags = extractLaunchFlags(argv) } catch (e) { err((e as Error)?.message ?? String(e)); return 2 }
    if (flags.profile !== undefined || flags.workspace !== undefined) {
      try {
        applyProfileSelection(flags.profile ?? process.env.DEAPTH_PROFILE)
        const wsArg = flags.workspace ?? process.env.DEAPTH_WORKSPACE?.trim()
        if (wsArg) await applyWorkspaceSelection(wsArg)
      } catch (e) {
        err((e as Error)?.message ?? String(e))
        return 1
      }
      const next = flags.rest
      if (!next.length) return isInteractiveTTY() ? tuiCommand([]) : chatCommand([])
      if (!next[0]!.startsWith('-')) return main(next)
      return chatWantsTui(next) ? tuiCommand(next) : chatCommand(next.filter((a) => a !== '--cli'))
    }
    if (chatWantsTui(argv)) return tuiCommand(argv)
    return chatCommand(argv.filter((a) => a !== '--cli'))
  }

  const spec = findCommand(first)
  // help (deapth <cmd> --help / deapth <cmd> <sub> --help): hand off to commander to parse and render
  if (rest.includes('--help') || rest.includes('-h')) {
    program.exitOverride()
    try { program.parse(argv, { from: 'user' }) } catch (e) {
      if (e instanceof CommanderError) return e.exitCode === 0 ? 0 : 2
      throw e
    }
    return 0
  }
  if (!spec) {
    // plugin CLI subcommand fallback (api.registerCliCommand)
    let pctx: { fiber?: { dispose?: () => void }; pluginLoader?: { runCliCommand: (n: string, a: string[]) => Promise<{ found: boolean; code: number }> } } | undefined
    try {
      const { boot } = await import('@deapth/app-boot')
      pctx = (await boot()) as typeof pctx
      const r = await pctx?.pluginLoader?.runCliCommand(first, rest)
      if (r?.found) return r.code
    } catch { /* fallthrough */ }
    finally { try { pctx?.fiber?.dispose?.() } catch { /* ignore */ } }
    err(`unknown command '${first}' (run 'deapth --help' for available commands)`)
    return 2
  }
  // unified unknown-subcommand hint (for commands with a subcommand table): `deapth cron nope` → print the subcommand list to stderr, exit 2
  if (spec.subcommands?.length && rest[0] && !rest[0].startsWith('-')) {
    const known = spec.subcommands.some((s) => s.name === rest[0] || (s.aliases ?? []).includes(rest[0]!))
    if (!known) {
      const c = commandMap.get(spec.name)
      process.stderr.write(`unknown subcommand '${rest[0]}' for 'deapth ${spec.name}'\n${c ? c.helpInformation() : renderCommandHelp(spec, rest[0])}`)
      return 2
    }
  }
  // commander handles command/subcommand/option validation and parsing (business dispatch still goes through dispatch below)
  program.exitOverride()
  try { program.parse(argv, { from: 'user' }) } catch (e) {
    if (e instanceof CommanderError) {
      if (e.exitCode === 0) return 0
      return 2
    }
    throw e
  }

  switch (first) {
    case 'chat':
      // interactive terminals always go to the TUI (including -r/--resume, -c, -m, -s and other startup args); only -q/--oneshot/--format/--quiet/non-TTY/explicit --cli go through the classic CLI
      if (chatWantsTui(rest)) return tuiCommand(rest.filter((a) => a !== '--cli'))
      return chatCommand(rest.filter((a) => a !== '--cli'))
    case 'tui':
      return tuiCommand(rest)
    case 'run':
      return runCommand(rest)
    case 'sessions': {
      const sub = rest[0]
      if (sub === 'list' || sub === 'ls') {
        const li = rest.indexOf('--limit')
        const limit = li >= 0 ? Math.max(1, Number(rest[li + 1]) || 30) : 30
        return sessionsListCommand({ limit, json: rest.includes('--json') })
      }
      if (sub === 'resume' || sub === 'r') {
        const id = rest[1]
        if (!id) return usageError('sessions', 'resume')
        if (chatWantsTui(rest.slice(2))) return tuiCommand(['--resume', id, ...rest.slice(2)])
        return sessionsResumeCommand(id)
      }
      if (sub === 'rename') {
        const id = rest[1]
        const title = rest.slice(2).join(' ').trim()
        if (!id || !title) return usageError('sessions', 'rename')
        return sessionsRenameCommand(id, title)
      }
      if (sub === 'export') {
        const after = rest.slice(1)
        const fmtIdx = after.indexOf('--format')
        const format = fmtIdx >= 0 ? after[fmtIdx + 1] : undefined
        const positional = after.filter((a, i) => !a.startsWith('--') && !(fmtIdx >= 0 && i === fmtIdx + 1))
        const id = positional[0]
        if (!id) return usageError('sessions', 'export')
        return sessionsExportCommand(id, positional[1], format)
      }
      if (sub === 'delete' || sub === 'rm') {
        const id = rest[1]
        if (!id) return usageError('sessions', 'delete')
        return sessionsDeleteCommand(id)
      }
      if (sub === 'prune') return sessionsPruneCommand(rest.slice(1))
      if (sub === 'optimize') return sessionsOptimizeCommand()
      if (sub === 'repair') {
        return sessionsRepairCommand({
          checkOnly: rest.includes('--check-only'),
          noBackup: rest.includes('--no-backup'),
        })
      }
      return usageError('sessions')
    }
    case 'skills': {
      const sub = rest[0]
      if (!sub) return usageError('skills')
      if (sub === 'manage') {
        const json = rest.slice(1).join(' ').trim()
        if (!json) return usageError('skills', 'manage')
        return skillsManageCommand(json)
      }
      return await skillsCommand(rest)
    }
    case 'bundles':
      return await bundlesCommand(rest)
    case 'curator':
      return await curatorCommand(rest)
    case 'memory':
      if (!rest[0]) return usageError('memory')
      return await memoryCommand(rest)
    case 'vault':
      if (!rest[0]) return usageError('vault')
      return await vaultCommand(rest)
    case 'ontology':
      if (!rest[0]) return usageError('ontology')
      return await ontologyCommand(rest)
    case 'journey':
      return await journeyCommand(rest)
    case 'config': {
      const sub = rest[0]
      if (sub === 'get') {
        const key = rest[1]
        if (!key) return usageError('config', 'get')
        const value = await configGet(key)
        if (value !== '') process.stdout.write(value + '\n')
        return 0
      }
      if (sub === 'set') {
        const key = rest[1]
        const value = rest.slice(2).join(' ')
        if (!key || value === '') return usageError('config', 'set')
        await configSet(key, value)
        if (key === 'i18n.locale') reloadI18n()
        process.stdout.write(t('cli.configSet', { key }) + '\n')
        return 0
      }
      if (sub === 'unset' || sub === 'delete' || sub === 'rm') {
        const key = rest[1]
        if (!key) return usageError('config', 'unset')
        const removed = await configDelete(key)
        process.stdout.write(removed ? `✓ removed ${key}\n` : dim(`key '${key}' not set\n`))
        return 0
      }
      if (sub === 'show') {
        const text = await configShow()
        if (text) process.stdout.write(text.endsWith('\n') ? text : text + '\n')
        else err('no config.yaml (run `deapth config migrate` to create one)')
        return 0
      }
      if (sub === 'path') {
        process.stdout.write(configPath() + '\n')
        return 0
      }
      if (sub === 'migrate') {
        const added = await configMigrate()
        process.stdout.write(added.length > 0 ? t('cli.configUpdated', { added: added.join(', ') }) + '\n' : t('cli.configUpToDate') + '\n')
        return 0
      }
      return usageError('config')
    }
    case 'locale': {
      const loc = rest[0]?.toLowerCase()
      if (loc === 'zh' || loc === 'en') {
        await configSet('i18n.locale', loc)
        reloadI18n()
        process.stdout.write(t('cli.localeSet', { locale: loc }) + '\n')
        return 0
      }
      if (loc === undefined || loc === '') {
        process.stdout.write(t('cli.localeCurrent', { locale: currentLocale() }) + '\n')
        return 0
      }
      err(t('cli.localeUsage'))
      return 2
    }
    case 'cron': {
      const sub = rest[0]
      if (!sub) return usageError('cron')
      if (sub === 'list' || sub === 'ls') return cronListCommand(rest.slice(1))
      if (sub === 'status') return cronStatusCommand()
      if (sub === 'pause' || sub === 'resume' || sub === 'run') {
        const job = rest[1]
        if (!job) return usageError('cron', sub)
        if (sub === 'pause') return cronPauseCommand(job)
        if (sub === 'resume') return cronResumeCommand(job)
        const background = rest.slice(2).some((a) => a === '--background' || a === '-b' || a === '--detach' || a === '-d')
        return cronRunCommand(job, { background })
      }
      if (sub === 'add' || sub === 'create') {
        const args = rest.slice(1)
        const valueFlags = new Set(['name', 'deliver', 'timezone', 'script'])
        const boolFlags = new Set(['no-agent', 'no_agent'])
        const flags: Record<string, string | boolean> = {}
        const positional: string[] = []
        for (let i = 0; i < args.length; i++) {
          const a = args[i]!
          if (a.startsWith('--')) {
            const key = a.slice(2)
            if (valueFlags.has(key)) { flags[key] = args[i + 1] ?? ''; i++ }
            else if (boolFlags.has(key)) flags[key] = true
          } else positional.push(a)
        }
        const schedule = positional[0]
        const prompt = positional.slice(1).join(' ')
        const noAgent = flags['no-agent'] === true || flags['no_agent'] === true
        const script = typeof flags['script'] === 'string' ? flags['script'] : undefined
        if (!schedule || (!prompt && !(noAgent && script))) {
          return usageError('cron', 'add')
        }
        return cronAddCommand(schedule, prompt, {
          name: typeof flags['name'] === 'string' ? flags['name'] : undefined,
          deliver: typeof flags['deliver'] === 'string' ? flags['deliver'] : undefined,
          timezone: typeof flags['timezone'] === 'string' ? flags['timezone'] : undefined,
          script,
          noAgent,
        })
      }
      if (sub === 'edit' || sub === 'update') {
        const job = rest[1]
        if (!job) return usageError('cron', 'edit')
        const flag = (name: string): string | undefined => {
          const i = rest.indexOf(`--${name}`)
          return i >= 0 ? rest[i + 1] : undefined
        }
        const patch: { schedule?: string; prompt?: string; name?: string; deliver?: string; timezone?: string } = {}
        for (const k of ['schedule', 'prompt', 'name', 'deliver', 'timezone'] as const) {
          const v = flag(k)
          if (v !== undefined) patch[k] = v
        }
        if (!Object.keys(patch).length) {
          err('no changes given (use --schedule/--prompt/--name/--deliver/--timezone)')
          return 2
        }
        return cronEditCommand(job, patch)
      }
      if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
        const job = rest[1]
        if (!job) return usageError('cron', 'remove')
        return cronRemoveCommand(job)
      }
      if (sub === 'cancel' || sub === 'stop') {
        const job = rest[1]
        if (!job) return usageError('cron', 'cancel')
        return cronCancelCommand(job)
      }
      if (sub === 'history' || sub === 'runs') {
        const job = rest[1] && !rest[1].startsWith('--') ? rest[1] : undefined
        const li = rest.indexOf('--limit')
        const limit = li >= 0 ? Math.max(1, Number(rest[li + 1]) || 20) : 20
        return cronHistoryCommand(job, limit)
      }
      return usageError('cron')
    }
    case 'approvals':
      if (!rest[0]) return usageError('approvals')
      if (['pending', 'approve', 'deny', 'test'].includes(rest[0])) return await approvalsCommand(rest)
      return usageError('approvals')
    case 'mcp':
      if (!rest[0]) return usageError('mcp')
      return await mcpCommandNew(rest)
    case 'doctor':
      return doctorCommand(rest)
    case 'computer-use':
    case 'computeruse':
      return await computerUseCommand(rest)
    case 'install':
      return await installCommand(rest)
    case 'update':
      return await updateCommand(rest)
    case 'uninstall':
      return await uninstallCommand(rest)
    case 'migrate':
      return await migrateCommand(rest)
    case 'repair':
      return await repairCommand(rest)
    case 'gui':
    case 'desktop':
      return await guiCommand(rest)
    case 'cleanup':
      return await cleanupCommand(rest)
    case 'logs':
      return await logsCommandNew(rest)
    case 'status':
      return statusCommand(rest)
    case 'model':
      return await modelCommandNew(rest)
    case 'tools':
      if (!rest[0]) return await toolsCommandNew(['list'])
      if (rest[0].startsWith('-')) return await toolsCommandNew(['list', ...rest])
      if (['list', 'ls', 'disable', 'enable'].includes(rest[0])) return await toolsCommandNew(rest)
      return usageError('tools')
    case 'fallback':
      return await fallbackCommandNew(rest)
    case 'usage': {
      let sessionId: string | undefined
      for (let i = 0; i < rest.length; i++) {
        if ((rest[i] === '--session' || rest[i] === '-s') && rest[i + 1]) { sessionId = rest[i + 1]; i++ }
      }
      return usageCommand(sessionId, { json: rest.includes('--json') })
    }
    case 'insights':
      return insightsCommand(rest)
    case 'console':
      return consoleCommand()
    case 'checkpoints':
      return await checkpointsCommandNew(rest)
    case 'clipboard':
      return clipboardCommand(rest)
    case 'worktree':
      return worktreeCommand(rest)
    case 'monitoring':
      return await monitoringCommandNew(rest)
    case 'profile':
      return await profileCommandNew(rest)
    case 'workspace':
    case 'workspaces':
      return await workspaceCommandNew(rest)
    case 'skin':
      return await skinCommandNew(rest)
    case 'completion':
      return printCompletion(rest[0] ?? 'bash')
    case 'plugins':
      return await pluginsCommandNew(rest)
    case 'hooks':
      return await hooksCommandNew(rest)
    case 'sandbox':
      return await sandboxCommand(rest)
    case 'security':
      return await securityCommandNew(rest)
    case 'backup':
      return await backupCommandNew(rest)
    case 'import':
      return await importCommand(rest)
    case 'gateway':
      return await gatewayCommand(rest)
    case 'serve':
      return await serveCommand(rest)
    case 'acp':
      return await acpCommand(rest)
    case 'pause':
      return await pauseCommand(rest)
    case 'resume':
      return await resumeCommand()
    case 'setup':
      return await setupCommand()
    case 'auth':
      return await authCommand(rest)
    case 'dump':
      return await dumpCommand(rest)
    case 'prompt-size':
      return await promptSizeCommand(rest)
    default: {
      // plugin CLI subcommand (api.registerCliCommand): boot a minimal kernel, load the plugin, then dispatch
      let ctx: { fiber?: { dispose?: () => void }; pluginLoader?: { runCliCommand: (n: string, a: string[]) => Promise<{ found: boolean; code: number }> } } | undefined
      try {
        const { boot } = await import('@deapth/app-boot')
        ctx = (await boot()) as typeof ctx
        const r = await ctx?.pluginLoader?.runCliCommand(first, rest)
        if (r?.found) return r.code
      } catch { /* fallthrough unknown command */ }
      finally { try { ctx?.fiber?.dispose?.() } catch { /* ignore */ } }
      err(t('cli.unknownCommand', { cmd: first }))
      process.stderr.write(fullHelp())
      return 2
    }
  }
}
