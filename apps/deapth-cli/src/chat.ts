/**
 * Gateway-driven conversation commands: chat (interactive REPL) / run (single-shot streaming) / sessions resume.
 * Supports Hermes-style flags (see flags.ts): -q/--oneshot/-m/--provider/--reasoning/-t/-s/-Q/--format/
 * -r/--resume/-c/--continue/--in/--yolo/--max-turns/--gateway/--profile etc.; the event stream is compatible with
 * the stdio subprocess gateway and attaching to a running WebSocket gateway (multi-client).
 */

import { createInterface, type Interface } from 'node:readline'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { connectCliGateway, type CliGatewayClient, type GatewayEvent } from './gateway.ts'
import { dim, cyan, green, red, yellow, num, humanBytes } from './term.ts'
import { printTable } from './table.ts'
import { brandBanner, renderCommands } from './brand.ts'
import { t } from './i18n.ts'
import { configGet, deapthHome, workspaceRegistryFile } from './config.ts'
import { applyProfileSelection, applyWorkspaceSelection } from './launch.ts'
import { existsSync as existsFs, readFileSync as readFs } from 'node:fs'
import { emptyCounters, addUsage, renderStatusBar, type StatusCounters } from './statusbar.ts'
import { parseChatArgs, resolveQueryText, type ChatOptions } from './flags.ts'

type Rl = Interface

const write = (s: string) => process.stdout.write(s)
const dbg = (m: string) => { if (process.env.DEAPTH_CLI_DEBUG) process.stderr.write(`[cli-dbg] ${m}\n`) }
const writeErr = (e: unknown) => process.stderr.write(`${red('✗')} ${e instanceof Error ? e.message : String(e)}\n`)

/** Current model display name (provider/model, following the /model slash command; defaults back to the agentLoop default). */
async function resolveModel(opts: ChatOptions = {}): Promise<string> {
  const provider = opts.provider || (await configGet('model.provider')) || 'default'
  const model = opts.model || (await configGet('model.model')) || (await configGet('model.default')) || 'gpt-4o-mini'
  return `${provider}/${model}`
}

/** When spawning a local gateway, pass per-run base_url/api_key overrides via env (read by boot translate). */
function gatewayEnv(opts: ChatOptions): Record<string, string> | undefined {
  const override: Record<string, unknown> = {}
  if (opts.baseUrl) override.baseUrl = opts.baseUrl
  if (opts.apiKey) override.apiKey = opts.apiKey
  if (opts.provider) override.provider = opts.provider
  if (opts.model) override.model = opts.model
  if (opts.reasoning) override.reasoning_effort = opts.reasoning
  if (opts.maxTurns) override.max_turns = opts.maxTurns
  if (opts.ignoreRules) override.ignore_rules = true
  return Object.keys(override).length ? { DEAPTH_RUN_MODEL_OVERRIDE: JSON.stringify(override) } : undefined
}

/** Apply `--in DIR` / `--worktree`, returning the project directory and cwd. */
async function resolveWorkingDir(opts: ChatOptions): Promise<{ projectDir: string; cwd: string }> {
  if (opts.inDir) {
    const dir = opts.inDir
    if (!existsSync(dir)) throw new Error(`--in directory not found: ${dir}`)
    process.chdir(dir)
  }
  if (opts.worktree) {
    const r = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error('--worktree requires running inside a git repository')
    const rootRes = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' })
    const root = rootRes.stdout.trim()
    const name = `deapth-${Date.now().toString(36)}`
    const wtDir = join(root, '..', `${root.split('/').pop()}-${name}`)
    const add = spawnSync('git', ['worktree', 'add', '-b', name, wtDir], { encoding: 'utf8', cwd: root })
    if (add.status !== 0) throw new Error(`git worktree add failed: ${add.stderr?.trim() || add.stdout?.trim()}`)
    process.chdir(wtDir)
    write(dim(`worktree: ${wtDir} (branch ${name})\n`))
  }
  const projectDir = process.cwd()
  return { projectDir, cwd: process.cwd() }
}

/** Create / resolve the target session (guarantees multi-client attach won't misuse someone else's current session). */
async function resolveOrCreateSession(
  client: CliGatewayClient,
  opts: ChatOptions,
  projectDir: string,
  explicitSessionId?: string,
  workspaceId?: string,
): Promise<string> {
  const createParams = workspaceId ? { workspaceId } : { projectDir }
  if (explicitSessionId) return explicitSessionId
  const resume = opts.resume
  if (resume) {
    if (resume === 'latest') {
      const recent = (await client.call('session.most_recent')) as { session_id?: string | null }
      if (!recent?.session_id) throw new Error('no sessions found to resume')
      return String(recent.session_id)
    }
    return resume
  }
  if (opts.continueSession !== undefined) {
    const list = (await client.call('session.list')) as { sessions?: Array<Record<string, unknown>> }
    const rows = (list?.sessions ?? [])
      .slice()
      .sort((a, b) => num(b.started_at ?? b.createdAt) - num(a.started_at ?? a.createdAt))
    if (typeof opts.continueSession === 'string' && opts.continueSession.trim()) {
      const name = opts.continueSession.trim()
      const hit = rows.find((s) => String(s.id) === name || String(s.title ?? '') === name)
      if (hit) return String(hit.id)
      if (!opts.createIfMissing) throw new Error(`no session named '${name}' found (use --create-if-missing to create one)`)
      const created = (await client.call('session.create', createParams)) as { session_id?: string }
      if (!created?.session_id) throw new Error('failed to create session')
      return String(created.session_id)
    }
    if (!rows.length) throw new Error('no sessions found to continue')
    return String(rows[0]!.id)
  }
  const created = (await client.call('session.create', createParams)) as { session_id?: string }
  if (!created?.session_id) throw new Error('failed to create session')
  return String(created.session_id)
}

/** Build the per-run override params for prompt.submit (pass workspaceId when there is a workspace, rather than inferring from shell cwd). */
function runParams(opts: ChatOptions, projectDir: string, workspaceId?: string): Record<string, unknown> {
  const p: Record<string, unknown> = workspaceId ? { workspaceId } : { projectDir }
  if (opts.provider) p.provider = opts.provider
  if (opts.model) p.model = opts.model
  if (opts.reasoning) p.reasoning = opts.reasoning
  if (opts.toolsets) p.toolsets = opts.toolsets
  if (opts.skills?.length) p.skills = opts.skills
  if (opts.yolo) p.yolo = true
  if (opts.maxTurns) p.max_turns = opts.maxTurns
  if (opts.safeMode) p.safe_mode = true
  return p
}

/**
 * Persistent line reader: a persistent 'line' listener + a buffered queue, ensuring multi-line
 * input piped/scripted all at once is delivered line by line without loss (`readline/promises` question() drops lines with no listener).
 */
class LineReader {
  private readonly buffer: string[] = []
  private readonly waiters: Array<(line: string | null) => void> = []
  private streaming = false
  private streamHandler: ((line: string) => void) | null = null

  constructor(rl: Rl) {
    rl.on('line', (line) => {
      if (this.streaming && this.streamHandler) {
        this.streamHandler(line)
        return
      }
      const waiter = this.waiters.shift()
      if (waiter) waiter(line)
      else this.buffer.push(line)
    })
    rl.on('close', () => {
      for (const waiter of this.waiters.splice(0)) waiter(null)
    })
  }

  next(): Promise<string | null> {
    const buffered = this.buffer.shift()
    if (buffered !== undefined) return Promise.resolve(buffered)
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  beginStream(handler: (line: string) => void): void {
    this.streaming = true
    this.streamHandler = handler
  }

  endStream(): void {
    this.streaming = false
    this.streamHandler = null
  }
}

interface ChatResult {
  content: string
  sessionId: string
  turnId: string
  failed?: boolean
}

// ── approval ─────────────────────────────────────────────────────────────────────

async function handleApproval(client: CliGatewayClient, reader: LineReader, e: GatewayEvent): Promise<void> {
  const sessionId = String(e.sessionId ?? '')
  const requestId = String(e.requestId ?? '')
  const description = String(e.description ?? '')
  const command = String(e.command ?? '')
  const allowSession = e.allowSession === true
  const allowPermanent = e.allowPermanent === true

  write(`\n${yellow(t('cli.approvalTitle'))}\n`)
  write(`   ${t('cli.approvalDesc')}: ${description}\n`)
  write(`   ${t('cli.approvalCmd')}: ${command}\n`)

  const opts = ['/approve']
  if (allowSession) opts.push('/approve session')
  if (allowPermanent) opts.push('/approve always')
  opts.push('/deny')

  write(`${yellow('?')} ${t('cli.approvalPrompt')} ${opts.join(' | ')}: `)
  const answer = (await reader.next())?.trim().toLowerCase() ?? ''
  if (['/approve', 'approve', 'y', 'yes', '/approve once'].includes(answer)) {
    await client.call('approve', { session_id: sessionId, request_id: requestId, choice: 'once' })
  } else if (['/approve always', 'always'].includes(answer)) {
    await client.call('approve', { session_id: sessionId, request_id: requestId, choice: 'always' })
  } else if (['/approve session', 'session'].includes(answer)) {
    await client.call('approve', { session_id: sessionId, request_id: requestId, choice: 'session' })
  } else {
    await client.call('deny', { session_id: sessionId, request_id: requestId })
  }
}

// ── single-turn chat ────────────────────────────────────────────────────────────────

interface TurnUiOptions {
  reader: LineReader | null
  interactive: boolean
  quiet?: boolean
  streamJson?: boolean
  passSessionId?: boolean
}

async function runTurn(
  client: CliGatewayClient,
  ui: TurnUiOptions,
  content: string,
  sessionId: string | undefined,
  session: { model: string; counters: StatusCounters; startedAt: number },
  extraParams: Record<string, unknown> = {},
): Promise<ChatResult> {
  const { reader, interactive, quiet = false, streamJson = false } = ui
  const aux = (s: string) => {
    if (interactive && !quiet && !streamJson) process.stdout.write(s)
    else if (!quiet && !streamJson) process.stderr.write(s)
  }
  const emitJson = (obj: unknown) => {
    if (!streamJson) return
    process.stdout.write(JSON.stringify(obj) + '\n')
  }

  let sawToken = false
  let approvalQueue: Promise<void> = Promise.resolve()

  const sameSession = (e: GatewayEvent): boolean => {
    if (!sessionId) return true
    const sid = e.sessionId ?? e.session_id
    return sid === undefined || String(sid) === sessionId
  }

  const offEvent = client.on('event', (e) => {
    if (!streamJson || !sameSession(e)) return
    const type = String(e.type ?? '')
    if (type === 'gateway.ready' || type === 'sessions.changed') return
    const { type: _t, ...rest } = e
    emitJson({ type, ...rest })
  })
  const offToken = client.on('token', (e) => {
    if (!sameSession(e)) return
    sawToken = true
    if (quiet || streamJson) return
    write(String(e.text ?? ''))
  })
  const offThinking = client.on('thinking', (e) => {
    if (!sameSession(e) || quiet || streamJson) return
    aux(dim(String(e.text ?? '')))
  })
  const offToolStart = client.on('tool_start', (e) => {
    if (!sameSession(e) || quiet || streamJson) return
    aux(`\n${cyan('⏳')} ${String(e.name ?? '')} …`)
  })
  const offToolEnd = client.on('tool_end', (e) => {
    if (!sameSession(e) || quiet || streamJson) return
    aux((e.isError === true ? red(' ✗') : green(' ✓')) + '\n')
  })
  const offUsage = client.on('session.usage', (e) => {
    const p = e.payload as Record<string, unknown> | undefined
    if (!p || !session) return
    if (sessionId && e.session_id !== undefined && String(e.session_id) !== sessionId) return
    addUsage(session.counters, {
      inputTokens: num(p.input_tokens),
      outputTokens: num(p.output_tokens),
      cacheReadTokens: num(p.cache_read_tokens),
      cacheWriteTokens: num(p.cache_write_tokens),
      reasoningTokens: num(p.reasoning_tokens),
    })
  })
  const offApproval = client.on('approval_required', (e) => {
    if (!sameSession(e)) return
    if (reader && interactive) {
      approvalQueue = approvalQueue.then(() => handleApproval(client, reader, e))
    } else {
      aux(`\n${yellow('⚠️')} ${t('cli.autoDenied', { desc: String(e.description ?? '') })}\n`)
      void client.call('deny', { session_id: e.sessionId, request_id: e.requestId })
    }
  })

  try {
    dbg('calling chat')
    const params: Record<string, unknown> = { content, ...extraParams }
    if (sessionId) params.session_id = sessionId
    if (reader && interactive) {
      reader.beginStream((line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        void client
          .call('session.interrupt', { ...(sessionId ? { session_id: sessionId } : {}), message: trimmed })
          .catch(() => {})
      })
    }
    try {
      const result = (await client.call('chat', params)) as ChatResult
      const failed = /^\[turn failed\]/.test(String(result.content ?? ''))
      if (failed) result.failed = true
      if (failed && (quiet || streamJson)) {
        if (streamJson) emitJson({ type: 'error', message: result.content, session_id: result.sessionId ?? sessionId ?? null })
        else process.stderr.write(red('✗ ') + String(result.content).split('\n')[0] + '\n')
      } else if (quiet && !streamJson) {
        if (result.content) write(result.content.endsWith('\n') ? result.content : result.content + '\n')
      } else if (!sawToken && result.content && !streamJson) {
        write(result.content)
      }
      if (streamJson) emitJson({ type: 'result', content: result.content, session_id: result.sessionId ?? sessionId ?? null })
      await approvalQueue
      if (session && interactive && !quiet && !streamJson) {
        const elapsed = (Date.now() - session.startedAt) / 1000
        aux('\n' + dim(renderStatusBar({ model: session.model, counters: session.counters, elapsedSeconds: elapsed })) + '\n')
      }
      return result
    } finally {
      reader?.endStream()
    }
  } finally {
    offEvent(); offToken(); offThinking(); offToolStart(); offToolEnd(); offUsage(); offApproval()
  }
}

// ── REPL ─────────────────────────────────────────────────────────────────────

async function printReplHelp(client: CliGatewayClient): Promise<void> {
  let dynamic = ''
  try {
    const cat = (await client.call('commands.catalog')) as { commands?: Array<{ name: string; description?: string }> }
    if (cat?.commands?.length) {
      dynamic = '\n' + cat.commands.map((c) => `  /${c.name.padEnd(14)} ${c.description ?? ''}`).join('\n') + '\n'
    }
  } catch { /* fallback to static */ }
  write('\n' + renderCommands() + dynamic + '\n' + t('cli.replHelp'))
}

async function replLoop(
  client: CliGatewayClient,
  reader: LineReader,
  sessionId: string | undefined,
  session: { model: string; counters: StatusCounters; startedAt: number },
  opts: ChatOptions,
): Promise<string | undefined> {
  let sid = sessionId
  const projectDir = process.cwd()
  while (true) {
    if (process.stdin.isTTY) write(`${cyan('deapth')}${dim('> ')}`)
    const line = await reader.next()
    if (line === null) {
      if (process.stdin.isTTY) write('\n')
      break
    }
    const trimmed = line.trim()
    if (!trimmed) continue
    const lower = trimmed.toLowerCase()

    if (lower === '/exit' || lower === '/quit' || lower === 'exit' || lower === 'quit') break
    if (lower === '/help' || lower === 'help') {
      await printReplHelp(client)
      continue
    }
    if (lower === '/approve' || lower === '/deny') {
      write(dim(t('cli.replNoApproval') + '\n'))
      continue
    }

    if (trimmed.startsWith('/')) {
      try {
        const params: Record<string, unknown> = { content: trimmed, command: trimmed }
        if (sid) params.session_id = sid
        const res = (await client.call('slash', params)) as { output?: string; content?: string }
        const out = res?.output ?? res?.content ?? ''
        if (out) write('\n' + out + (out.endsWith('\n') ? '' : '\n'))
      } catch (error) {
        writeErr(error)
      }
      continue
    }

    try {
      const result = await runTurn(client, { reader, interactive: true, quiet: opts.quiet, streamJson: opts.format === 'stream-json' }, trimmed, sid, session, runParams(opts, projectDir, process.env.DEAPTH_WORKSPACE?.trim() || undefined))
      if (result.sessionId) sid = result.sessionId
    } catch (error) {
      writeErr(error)
    }
  }
  return sid
}

function prepareProcessEnv(opts: ChatOptions): void {
  // profile / workspace validation: fail explicitly when a named profile doesn't exist or a workspace doesn't exist (no silent fallback)
  applyProfileSelection(opts.profile ?? process.env.DEAPTH_PROFILE)
}

export async function chatCommand(argv: string[], resumeSessionId?: string): Promise<number> {
  const parsed = parseChatArgs(argv)
  if (parsed.error) {
    writeErr(new Error(parsed.error))
    return 2
  }
  const opts = parsed.opts
  try {
    prepareProcessEnv(opts)
    const wsArg = opts.workspace ?? process.env.DEAPTH_WORKSPACE?.trim()
    if (wsArg) await applyWorkspaceSelection(wsArg)
  } catch (e) {
    writeErr(e)
    return 1
  }
  const workspaceId = process.env.DEAPTH_WORKSPACE?.trim() || undefined
  if (opts.tui) {
    // --tui/--native: hand off to the TUI entry point (forward argv)
    const { spawn } = await import('node:child_process')
    const { findRepoRoot } = await import('./gateway.ts')
    const tuiBin = join(findRepoRoot(), 'apps', 'deapth-tui', 'bin', 'deapth-tui.mjs')
    if (!existsSync(tuiBin)) {
      writeErr(new Error(`TUI not found at ${tuiBin} — build it first (pnpm build)`))
      return 1
    }
    const child = spawn(process.execPath, [tuiBin, ...argv.filter((a) => a !== '--tui' && a !== '--native')], { stdio: 'inherit' })
    return await new Promise<number>((resolveP) => child.on('exit', (code) => resolveP(code ?? 0)))
  }
  if (opts.resume === undefined && resumeSessionId) opts.resume = resumeSessionId

  const query = await resolveQueryText(opts, parsed.positional)
  const nonTty = !process.stdin.isTTY
  const oneshot = query !== undefined && (opts.oneshot === true || opts.quiet === true || opts.format === 'stream-json' || nonTty)

  let work: { projectDir: string; cwd: string }
  try {
    work = await resolveWorkingDir(opts)
  } catch (e) {
    writeErr(e)
    return 1
  }

  let client: CliGatewayClient
  dbg('connecting gateway ' + (opts.gateway ?? 'stdio'))
  try {
    client = await connectCliGateway({ ...(opts.gateway ? { gateway: opts.gateway } : {}), ...(gatewayEnv(opts) ? { env: gatewayEnv(opts)! } : {}) })
  } catch (e) {
    writeErr(e)
    return 1
  }
  dbg('gateway connected')
  const session = { model: await resolveModel(opts), counters: emptyCounters(), startedAt: Date.now() }
  const extra = runParams(opts, work.projectDir, workspaceId)

  try {
    dbg('creating/resolving session')
    const sessionId = await resolveOrCreateSession(client, opts, work.projectDir, undefined, workspaceId)
    dbg('session=' + sessionId)
    if (oneshot) {
      const result = await runTurn(client, { reader: null, interactive: false, quiet: opts.quiet, streamJson: opts.format === 'stream-json', passSessionId: opts.passSessionId }, query!, sessionId, session, extra)
      if (!opts.quiet && !opts.format?.includes('json') && result.content && process.stdout.isTTY) write('\n')
      else if (!opts.quiet && opts.format !== 'stream-json' && !process.stdout.isTTY) write('\n')
      if (opts.passSessionId) process.stderr.write(`session_id: ${result.sessionId ?? sessionId}\n`)
      return result.failed ? 1 : 0
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    const reader = new LineReader(rl)
    try {
      if (!opts.quiet) {
        write(brandBanner() + '\n')
        write(dim(t('cli.chatHint') + '\n\n'))
      }
      if (opts.resume) write(dim(t('cli.resumedSession', { id: sessionId }) + '\n'))
      let sid: string | undefined = sessionId
      // -q under a TTY acts as the first-turn input (interactive session)
      if (query !== undefined) {
        try {
          const result = await runTurn(client, { reader: null, interactive: !opts.quiet, quiet: opts.quiet }, query, sid, session, extra)
          sid = result.sessionId ?? sid
        } catch (e) {
          writeErr(e)
        }
      }
      await replLoop(client, reader, sid, session, opts)
    } finally {
      rl.close()
    }
    return 0
  } catch (error) {
    writeErr(error)
    return 1
  } finally {
    await client.close()
  }
}

// ── run (single-shot streaming / legacy signature compatibility) ─────────────────────────────

export async function runCommand(promptOrArgv: string | string[], extraOpts: ChatOptions = {}): Promise<number> {
  if (typeof promptOrArgv === 'string') {
    return await chatCommand(['--oneshot', '-q', promptOrArgv, ...(extraOpts.gateway ? ['--gateway', extraOpts.gateway] : [])])
  }
  // run's positional prompt is equivalent to chat -q <prompt> --oneshot
  const parsed = parseChatArgs(promptOrArgv)
  if (parsed.error) {
    writeErr(new Error(parsed.error))
    return 2
  }
  if (parsed.opts.query === undefined && parsed.positional.length) {
    parsed.opts.query = parsed.positional.join(' ')
  }
  parsed.opts.oneshot = true
  if (parsed.opts.quiet === undefined) parsed.opts.quiet = false
  return await chatCommand(buildChatArgv(parsed.opts), extraOpts.resume)
}

/** Reconstruct the parsed ChatOptions back into an argv that chatCommand can parse again (simplified internal bridge). */
function buildChatArgv(opts: ChatOptions): string[] {
  const out: string[] = []
  if (opts.query !== undefined) out.push('-q', opts.query)
  if (opts.queryFile) out.push('--query-file', opts.queryFile)
  if (opts.oneshot) out.push('--oneshot')
  if (opts.model) out.push('-m', opts.model)
  if (opts.provider) out.push('--provider', opts.provider)
  if (opts.baseUrl) out.push('--base-url', opts.baseUrl)
  if (opts.apiKey) out.push('--api-key', opts.apiKey)
  if (opts.reasoning) out.push('--reasoning', opts.reasoning)
  if (opts.toolsets) out.push('-t', opts.toolsets)
  for (const s of opts.skills ?? []) out.push('-s', s)
  if (opts.quiet) out.push('-Q')
  if (opts.format) out.push('--format', opts.format)
  if (opts.resume) out.push('-r', opts.resume)
  if (opts.continueSession !== undefined) out.push('-c', ...(typeof opts.continueSession === 'string' ? [opts.continueSession] : []))
  if (opts.createIfMissing) out.push('--create-if-missing')
  if (opts.inDir) out.push('--in', opts.inDir)
  if (opts.worktree) out.push('-w')
  if (opts.checkpoints) out.push('--checkpoints')
  if (opts.yolo) out.push('--yolo')
  if (opts.safeMode) out.push('--safe-mode')
  if (opts.maxTurns) out.push('--max-turns', String(opts.maxTurns))
  if (opts.ignoreUserConfig) out.push('--ignore-user-config')
  if (opts.ignoreRules) out.push('--ignore-rules')
  if (opts.passSessionId) out.push('--pass-session-id')
  if (opts.verbose) out.push('-v')
  if (opts.gateway) out.push('--gateway', opts.gateway)
  if (opts.profile) out.push('--profile', opts.profile)
  return out
}

// ── sessions ─────────────────────────────────────────────────────────────────

export async function sessionsListCommand(opts: { limit?: number; json?: boolean } = {}): Promise<number> {
  try {
    const { boot } = await import('@deapth/app-boot')
    await import('@deapth/session-persistence')
    const ctx = await boot()
    try {
      const snaps = (await ctx.sessionPersistence.list())
        .slice()
        .sort((a, b) => b.header.createdAt - a.header.createdAt)
        .slice(0, opts.limit ?? 30)
      if (opts.json) {
        write(JSON.stringify(snaps.map((s) => ({
          id: String(s.header.id),
          created_at: s.header.createdAt,
          cwd: s.header.cwd,
          project_dir: s.header.projectDir,
          event_count: s.eventCount ?? null,
          size_bytes: s.sizeBytes ?? null,
        })), null, 2) + '\n')
        return 0
      }
      if (!snaps.length) {
        write(t('cli.noSessions') + '\n')
        return 0
      }
      printTable([
        { header: '#', align: 'right', weight: 0, maxWidth: 4 },
        { header: 'Session ID', weight: 0, maxWidth: 32 },
        { header: 'Created', weight: 0, maxWidth: 20 },
        { header: 'Events', align: 'right', weight: 0, maxWidth: 7 },
        { header: 'Size', align: 'right', weight: 0, maxWidth: 8 },
        { header: 'Project', weight: 1, maxWidth: 40 },
      ], snaps.map((s, i) => [String(i + 1), String(s.header.id), new Date(s.header.createdAt).toISOString().replace('T', ' ').slice(0, 19), String(s.eventCount ?? '—'), humanBytes(s.sizeBytes), s.header.projectDir || s.header.cwd || '—']), { footer: `${snaps.length} session(s)` })
      return 0
    } finally {
      try { ctx.fiber.dispose() } catch { /* ignore */ }
    }
  } catch (error) {
    writeErr(error)
    return 1
  }
}

export async function sessionsResumeCommand(id: string): Promise<number> {
  return await chatCommand(['--resume', id])
}

// ── skills (compat retained: read the output field; main implementation in skills-cli.ts) ─────────────────

export async function skillsListCommand(): Promise<number> {
  try {
    const client = await connectCliGateway()
    try {
      const res = (await client.call('slash', { content: '/skills' })) as { output?: string; content?: string }
      write((res?.output ?? res?.content ?? '') + '\n')
      return 0
    } finally {
      await client.close()
    }
  } catch (error) {
    writeErr(error)
    return 1
  }
}
