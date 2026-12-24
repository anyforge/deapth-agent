/**
 * Management subcommands (manage surface): an incremental adaptation of the Hermes core command surface, adapted from Hermes help descriptions.
 * Two categories:
 *   - Call kernel services (boot → ctx.*): fallback (ctx.llm), insights (session usage aggregation),
 *     security (redact/scope state + plugin directory scan).
 *   - Pure filesystem/process (no boot): checkpoints, clipboard, worktree, profile,
 *     skin, completion, plugins, bundles, backup, monitoring (reads config), console (safe REPL).
 */

import { readdir, readFile, stat as fsStat, rm as fsRm, mkdir } from 'node:fs/promises'
import { existsSync, readFileSync, type Dirent } from 'node:fs'
import { homedir } from 'node:os'
import { join, basename, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'
import { parse as parseYaml } from 'yaml'
import { boot } from '@deapth/app-boot'
import type { Context } from '@deapth/cordis'
import { SessionId } from '@deapth/session'
import type { SessionEvent } from '@deapth/session'
import '@deapth/session-persistence'
import '@deapth/session-query'
import '@deapth/llm'
import { deapthHome, configPath, configGet } from './config.ts'
import { dim, bold, green, red, yellow, formatBytes, formatTokenCount } from './term.ts'
import { statusCommand, doctorCommand, toolsCommand, modelCommand, cronListCommand } from './admin.ts'

const write = (s: string) => process.stdout.write(s)
const writeErr = (e: unknown) => process.stderr.write(`${red('✗')} ${e instanceof Error ? e.message : String(e)}\n`)

/** boot kernel → run fn → dispose fiber (same as admin.runAdmin). */
async function runAdmin(fn: (ctx: Context) => Promise<void>): Promise<number> {
  let ctx: Context | undefined
  try {
    ctx = await boot()
    await fn(ctx)
    return 0
  } catch (error) {
    writeErr(error)
    return 1
  } finally {
    try {
      ctx?.fiber.dispose()
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// console —— safe command REPL (simplified)
// ---------------------------------------------------------------------------

const CONSOLE_COMMANDS: ReadonlyArray<readonly [string, string]> = [
  ['status', 'kernel status summary'],
  ['doctor', 'boot all services + health check'],
  ['tools', 'list registered tools'],
  ['model', 'current provider/model'],
  ['cron list', 'list scheduled jobs'],
  ['help', 'this list'],
  ['exit', 'leave the console'],
]

/** `deapth console`: safe command REPL (not a raw shell, only exposes curated commands). */
export async function consoleCommand(): Promise<number> {
  write(`${bold('deapth console')} ${dim('— curated command REPL (not a raw shell)')}\n`)
  for (const [cmd, desc] of CONSOLE_COMMANDS) {
    write(`  ${green(cmd.padEnd(10))}${dim(desc)}\n`)
  }
  write(dim('\nRun `deapth <command>` from the shell for the full surface.\n\n'))
  const rl: Interface = createInterface({ input: process.stdin, output: process.stdout })
  const ask = (q: string) => new Promise<string>((res) => rl.question(q, res))
  let exitCode = 0
  try {
    while (true) {
      const line = (await ask('deapth> ')).trim()
      if (!line) continue
      const lower = line.toLowerCase()
      if (lower === 'exit' || lower === 'quit') break
      if (lower === 'help') {
        for (const [cmd, desc] of CONSOLE_COMMANDS) write(`  ${green(cmd.padEnd(10))}${dim(desc)}\n`)
        continue
      }
      switch (lower) {
        case 'status':
          exitCode = await statusCommand()
          break
        case 'doctor':
          exitCode = await doctorCommand()
          break
        case 'tools':
          exitCode = await toolsCommand()
          break
        case 'model':
          exitCode = await modelCommand()
          break
        case 'cron list':
          exitCode = await cronListCommand()
          break
        default:
          write(dim(`unknown console command '${line}' (try help)\n`))
      }
    }
  } finally {
    rl.close()
  }
  return exitCode
}

// ---------------------------------------------------------------------------
// checkpoints —— ~/.deapth/checkpoints directory
// ---------------------------------------------------------------------------

/** `deapth checkpoints [prune]`: list / prune ~/.deapth/checkpoints. */
export async function checkpointsCommand(args: string[]): Promise<number> {
  const dir = join(deapthHome(), 'checkpoints')
  const prune = args.includes('prune') || args.includes('clear')
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [] as import('node:fs').Dirent[])
  const files = entries.filter((e) => e.isFile()).map((e) => e.name).sort()
  if (files.length === 0) {
    write(dim(`no checkpoints in ${dir}\n`))
    return 0
  }
  if (prune) {
    let removed = 0
    for (const f of files) {
      await fsRm(join(dir, f), { force: true }).catch(() => {})
      removed++
    }
    write(`removed ${removed} checkpoint(s) from ${dir}\n`)
    return 0
  }
  write(`${bold('checkpoints')} (${files.length})\n`)
  let total = 0
  for (const f of files) {
    const s = await fsStat(join(dir, f)).catch(() => undefined)
    total += s?.size ?? 0
    write(`  ${f}${s ? dim(`  ${formatBytes(s.size)}`) : ''}\n`)
  }
  write(dim(`  total ${formatBytes(total)}\n`))
  return 0
}

// ---------------------------------------------------------------------------
// clipboard —— read the local clipboard (device-local)
// ---------------------------------------------------------------------------

function readClipboardText(): string | null {
  const platform = process.platform
  if (platform === 'darwin') {
    const r = spawnSync('pbpaste', [], { encoding: 'utf8' })
    return r.status === 0 ? r.stdout : null
  }
  if (platform === 'linux') {
    for (const bin of ['xclip', 'xsel']) {
      const args = bin === 'xclip' ? ['-selection', 'clipboard', '-o'] : ['--clipboard', '--output']
      const r = spawnSync(bin, args, { encoding: 'utf8' })
      if (r.status === 0) return r.stdout
    }
  }
  return null
}

/** `deapth clipboard [text|image]`: read clipboard text or save a clipboard image (device-local, no gateway). */
export async function clipboardCommand(args: string[]): Promise<number> {
  if (args[0] === 'image') {
    const out = args[1] && !args[1].startsWith('-') ? args[1] : join(process.cwd(), `clipboard-${Date.now()}.png`)
    const outDir = dirname(out)
    try { mkdir(outDir, { recursive: true }) } catch { /* ignore */ }
    if (process.platform === 'darwin') {
      const script = [
        `set outFile to POSIX file "${out.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`,
        'set pngData to the clipboard as «class PNGf»',
        'set fh to open for access outFile with write permission',
        'write pngData to fh',
        'close access fh',
      ].join('\n')
      const r = spawnSync('osascript', ['-e', script], { encoding: 'utf8' })
      if (r.status === 0 && existsSync(out)) { write(out + '\n'); return 0 }
      writeErr(new Error(`clipboard image extraction failed on macOS (no image on clipboard?): ${r.stderr?.trim() || 'osascript failed'}`))
      return 1
    }
    if (process.platform === 'linux') {
      const r = spawnSync('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o'], { maxBuffer: 64 * 1024 * 1024 })
      if (r.status === 0 && r.stdout && (r.stdout as Buffer).length > 0) {
        const { writeFileSync } = await import('node:fs')
        writeFileSync(out, r.stdout as Buffer)
        write(out + '\n')
        return 0
      }
      writeErr(new Error('clipboard image extraction failed (install xclip and copy an image first)'))
      return 1
    }
    writeErr(new Error('clipboard image extraction is only supported on macOS and Linux (X11 xclip)'))
    return 1
  }
  const text = readClipboardText()
  if (text === null) {
    writeErr(new Error(`cannot read clipboard (${process.platform === 'darwin' ? 'pbpaste' : 'xclip/xsel'} not available)`))
    return 1
  }
  if (text.length === 0) {
    writeErr(new Error('clipboard is empty'))
    return 1
  }
  write(text.endsWith('\n') ? text : text + '\n')
  return 0
}

// ---------------------------------------------------------------------------
// worktree —— git worktree audit / cleanup
// ---------------------------------------------------------------------------

/** `deapth worktree [list|audit|remove]`: list/audit/remove git worktrees. */
export async function worktreeCommand(args: string[]): Promise<number> {
  const sub = args[0] ?? 'list'
  const json = args.includes('--json')
  if (sub === 'list' || sub === 'ls' || sub === 'audit') {
    const r = spawnSync('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8' })
    if (r.status !== 0) {
      writeErr(new Error(r.stderr?.trim() || 'git worktree list failed (not a git repository?)'))
      return 1
    }
    const blocks = r.stdout.split(/\n\n+/).map((b) => b.trim()).filter(Boolean)
    const rows = blocks.map((b) => {
      const fields: Record<string, string> = {}
      for (const line of b.split('\n')) {
        const sp = line.indexOf(' ')
        if (sp < 0) fields[line] = 'true'
        else fields[line.slice(0, sp)] = line.slice(sp + 1)
      }
      const path = fields.worktree ?? ''
      const branch = fields.branch?.replace(/^refs\/heads\//, '') ?? ''
      return { path, branch, detached: 'detached' in fields, bare: 'bare' in fields, prunable: 'prunable' in fields, locked: 'locked' in fields }
    })
    const stale = rows.filter((x) => x.prunable || (x.path && !existsSync(x.path)))
    if (sub === 'audit') {
      for (const x of rows) {
        const issues1 = [x.prunable ? 'prunable' : '', x.path && !existsSync(x.path) ? 'missing' : '', x.detached ? 'detached' : ''].filter(Boolean)
        if (issues1.length) (x as { issues?: string[] }).issues = issues1
      }
    }
    if (json) {
      write(JSON.stringify({ mode: sub, count: rows.length, stale: stale.length, worktrees: rows }, null, 2) + '\n')
      return 0
    }
    write(`${bold('git worktrees')} (${rows.length}${stale.length ? `, ${stale.length} stale` : ''})\n`)
    for (const x of rows) {
      const issues1 = [x.prunable ? 'prunable' : '', x.path && !existsSync(x.path) ? 'missing' : '', x.detached ? 'detached' : ''].filter(Boolean)
      write(`  ${x.path}${x.branch ? `  [${x.branch}]` : ''}${issues1.length ? dim(`  (${issues1.join(', ')})`) : ''}\n`)
    }
    if (sub === 'audit' && stale.length) write(dim(`  stale/prunable worktrees can be cleaned with: deapth worktree remove <path>\n`))
    return 0
  }
  if (sub === 'remove' || sub === 'rm') {
    const target = args[1]
    if (!target) { writeErr(new Error('usage: deapth worktree remove <path> [--force]')); return 2 }
    const force = args.includes('--force') || args.includes('-f')
    const r = spawnSync('git', ['worktree', 'remove', ...(force ? ['--force'] : []), target], { encoding: 'utf8' })
    if (r.status !== 0) {
      const errText = (r.stderr || r.stdout || '').trim()
      writeErr(new Error(`git worktree remove failed: ${errText || 'unknown error'}${errText && !/--force/.test(errText) ? '' : ' (use --force to force removal)'}`))
      return 1
    }
    write(`${green('✓')} removed worktree ${target}\n`)
    return 0
  }
  writeErr(new Error('usage: deapth worktree [list|audit|remove <path>]'))
  return 2
}

// ---------------------------------------------------------------------------
// profile —— ~/.deapth/profiles directory (multi-profile instances)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// skin —— skin/theme (deapth blue-purple gradient built-in)
// ---------------------------------------------------------------------------

/** `deapth skin [list|use]`: list/switch skins. */
export async function skinCommand(args: string[]): Promise<number> {
  const sub = args[0] ?? 'list'
  if (sub === 'list') {
    write(`${bold('skins')}\n`)
    write(`  ${green('default')}  ${dim('#3B6DF5 → #6C5CE7 → #8B5CF6 (deapth blue-violet gradient)')}\n`)
    return 0
  }
  if (sub === 'use') {
    const name = args[1] ?? ''
    write(dim(`skin '${name}' — active skin is the built-in blue-violet gradient (set `) + `display.skin` + dim(' in config.yaml to persist)') + '\n')
    return 0
  }
  writeErr(new Error('usage: deapth skin list | use <name>'))
  return 2
}

// ---------------------------------------------------------------------------
// completion —— shell completion scripts
// ---------------------------------------------------------------------------

/** Top-level command list (for completion scripts). */
const TOP_LEVEL_COMMANDS = [
  'chat', 'run', 'console', 'sessions', 'checkpoints', 'clipboard', 'worktree',
  'config', 'locale', 'model', 'fallback', 'skin', 'profile', 'plugins', 'completion',
  'skills', 'memory', 'bundles', 'curator', 'cron', 'mcp', 'approvals', 'tools',
  'status', 'doctor', 'logs', 'usage', 'monitoring', 'insights', 'security', 'backup',
  'tui', 'help', 'version',
]

function completionForShell(shell: string): string {
  const words = TOP_LEVEL_COMMANDS.join(' ')
  switch (shell) {
    case 'zsh':
      return `#compdef deapth\n_deapth() {\n  _arguments '1:command:(${words})' '*::arg:->args'\n}\n_deapth "$@"\n`
    case 'fish':
      return TOP_LEVEL_COMMANDS.map((c) => `complete -c deapth -n '__fish_use_subcommand' -a '${c}'`).join('\n') + '\n'
    case 'bash':
    default:
      return `_deapth_complete() {\n  local cur="\${COMP_WORDS[COMP_CWORD]}"\n  if [ "$COMP_CWORD" -eq 1 ]; then\n    COMPREPLY=( $(compgen -W "${words}" -- "$cur") )\n  fi\n}\ncomplete -F _deapth_complete deapth\n`
  }
}

/** `deapth completion [bash|zsh|fish]`: print the shell completion script. */
export async function completionCommand(shell = 'bash'): Promise<number> {
  if (!['bash', 'zsh', 'fish'].includes(shell)) {
    writeErr(new Error(`unknown shell '${shell}' (choose bash, zsh, or fish)`))
    return 2
  }
  write(completionForShell(shell))
  return 0
}

// ---------------------------------------------------------------------------
// plugins —— ~/.deapth/plugins directory
// ---------------------------------------------------------------------------

/** `deapth plugins [list]`: list user plugins. */
export async function pluginsCommand(args: string[]): Promise<number> {
  const dir = join(deapthHome(), 'plugins')
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [] as import('node:fs').Dirent[])
  const names = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort()
  if (names.length === 0) {
    write(dim(`no plugins installed (${dir})\n`))
    return 0
  }
  write(`${bold('plugins')} (${names.length})\n`)
  for (const n of names) {
    const manifest = join(dir, n, 'package.json')
    const desc = existsSync(manifest)
      ? (() => {
          try {
            return (JSON.parse(readFileSync(manifest, 'utf8')) as { description?: string }).description ?? ''
          } catch {
            return ''
          }
        })()
      : ''
    write(`  ${green(n)}${desc ? dim(`  ${desc}`) : ''}\n`)
  }
  return 0
}

// ---------------------------------------------------------------------------
// bundles —— ~/.deapth/bundles skill bundles
// ---------------------------------------------------------------------------

/** `deapth bundles [list]`: list skill bundles. */
export async function bundlesCommand(args: string[]): Promise<number> {
  const dir = join(deapthHome(), 'bundles')
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [] as import('node:fs').Dirent[])
  const names = entries.filter((e) => e.isFile() || e.isDirectory()).map((e) => e.name).sort()
  if (names.length === 0) {
    write(dim(`no skill bundles (${dir})\n`))
    return 0
  }
  write(`${bold('bundles')} (${names.length})\n`)
  for (const n of names) write(`  ${n}\n`)
  return 0
}

// ---------------------------------------------------------------------------
// fallback —— ctx.llm fallback chain
// ---------------------------------------------------------------------------

/** `deapth fallback [list]`: show the fallback chain. */
export async function fallbackCommand(args: string[]): Promise<number> {
  return runAdmin(async (ctx) => {
    const providers = ctx.llm.providers()
    if (providers.length === 0) {
      write(dim('no LLM providers registered\n'))
      return
    }
    write(`${bold('providers')}: ${providers.join(', ')}\n`)
    for (const p of providers) {
      const chain = ctx.llm.fallbackChain(p)
      if (chain.length > 0) {
        write(`  ${p} ${yellow('→')} ${chain.map((f) => `${f.provider}${f.model ? `/${f.model}` : ''}`).join(' → ')}\n`)
      }
    }
    if (providers.every((p) => ctx.llm.fallbackChain(p).length === 0)) {
      write(dim('  (no fallback chains configured — set `fallback.providers` in config.yaml)\n'))
    }
  })
}

// ---------------------------------------------------------------------------
// insights —— session history usage aggregation
// ---------------------------------------------------------------------------

interface UsageTotals {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  calls: number
  sessions: number
}

/** `deapth insights [--days N]`: aggregate session usage over the last N days. */
export async function insightsCommand(args: string[]): Promise<number> {
  let days = 30
  const i = args.indexOf('--days')
  if (i >= 0 && args[i + 1]) days = Math.max(1, Number(args[i + 1]) || 30)
  const since = Date.now() - days * 86400_000
  return runAdmin(async (ctx) => {
    const snaps = await ctx.sessionPersistence.list()
    const totals: UsageTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0, sessions: 0 }
    for (const snap of snaps) {
      if (snap.header.createdAt < since) continue
      totals.sessions += 1
      try {
        const handle = await ctx.sessionPersistence.open(snap.header.id, 'read')
        try {
          const { events } = await handle.read()
          for (const e of events as SessionEvent[]) {
            const u = e.usage
            if (!u) continue
            totals.calls += 1
            totals.inputTokens += u.inputTokens ?? 0
            totals.outputTokens += u.outputTokens ?? 0
            totals.cacheReadTokens += u.cacheReadTokens ?? 0
            totals.cacheWriteTokens += u.cacheWriteTokens ?? 0
            totals.reasoningTokens += u.reasoningTokens ?? 0
          }
        } finally {
          await handle.close().catch(() => {})
        }
      } catch {
        // A single failed session read does not block the rest
      }
    }
    const total = totals.inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheWriteTokens + totals.reasoningTokens
    if (args.includes('--json')) {
      write(JSON.stringify({ days, ...totals, total }, null, 2) + '\n')
      return
    }
    write(`${bold('usage insights')} ${dim(`(last ${days} day(s))`)}\n`)
    write(`  sessions:  ${totals.sessions}\n`)
    write(`  LLM calls: ${totals.calls}\n`)
    write(`  input:     ${formatTokenCount(totals.inputTokens)}\n`)
    write(`  output:    ${formatTokenCount(totals.outputTokens)}\n`)
    write(`  cache:     ${formatTokenCount(totals.cacheReadTokens)}r / ${formatTokenCount(totals.cacheWriteTokens)}w\n`)
    write(`  reasoning: ${formatTokenCount(totals.reasoningTokens)}\n`)
    write(`  total:     ${formatTokenCount(total)}\n`)
  })
}

// ---------------------------------------------------------------------------
// backup —— zip up ~/.deapth
// ---------------------------------------------------------------------------

/** `deapth backup [out.zip]`: package the deapth home directory (excluding large indexes/caches). */
export async function backupCommand(args: string[]): Promise<number> {
  const out = args.find((a) => !a.startsWith('-')) ?? join(process.cwd(), `deapth-backup-${new Date().toISOString().slice(0, 10)}.zip`)
  const home = deapthHome()
  // Exclusions: index (disposable sqlite index), cache (spill cache), logs (rotating logs)
  const excludes = ['index', 'states/cache', 'logs']
  const argsZip = ['-r', '-q', out, basename(home), ...excludes.flatMap((e) => ['-x', `${basename(home)}/${e}/*`])]
  const r = spawnSync('zip', argsZip, { cwd: join(home, '..'), encoding: 'utf8' })
  if (r.status !== 0) {
    writeErr(new Error(`zip failed: ${r.stderr?.trim() || 'zip not available'}`))
    return 1
  }
  const s = await fsStat(out).catch(() => undefined)
  write(`${green('✓')} backed up ${home} → ${out}${s ? ` (${formatBytes(s.size)})` : ''}\n`)
  return 0
}
