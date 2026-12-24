/**
 * @deapth/execution-shell — the bash+shell section: terminal + process_manage + ProcessRegistry.
 *
 * Phase A (subprocess seam wiring):
 *   - background processes are created by `ProcessRegistryService` (`ctx.processes`) via `ctx.subprocess` (process group, bounded output + spill);
 *   - completion results uniformly enter `ctx.completions` (CompletionQueue), no longer dropped into a global Map;
 *   - metadata persists to `<home>/states/processes.json`; a gateway restart marks old running records lost (without wrongly killing a reused pid).
 *
 * Semantics/fallback adapted from Hermes `tools/terminal_tool*.py` + `terminal_backends/process_registry*.py`;
 * engineering shape (seam/provider/bounded dispose) adapted from similar implementations' `packages/subprocess`.
 */
import { exec, spawn, type ChildProcess } from 'node:child_process'
import { activeSubprocess } from '@deapth/execution-subprocess'
import { promisify } from 'node:util'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { Context, Service } from '@deapth/cordis'
import type { ToolDefinition, ToolExecutionContext } from '@deapth/tools'
import { platform, killTree } from '@deapth/platform'
// import service packages to load ctx module augmentations (subprocess/completions/approval/scope)
import '@deapth/approval'
import '@deapth/execution-subprocess'
import '@deapth/completions'
import type { SubprocessExit, SubprocessHandle } from '@deapth/execution-subprocess'
import {
  SandboxUnavailableError,
  resolveConfinement,
  confinedShellSpawn,
  confinementNote,
  type SandboxPolicyContext,
  type SandboxPolicyService,
  type SandboxConfinement,
} from '@deapth/scope'

declare module '@deapth/cordis' {
  interface Context {
    processes: ProcessRegistryService
  }
}

const execAsync = promisify(exec)

// ===========================================================================
// shared utilities
// ===========================================================================
const err = (msg: string) => ({ success: false, error: msg })

function argStr(args: Record<string, unknown>, key: string, fallback = ''): string {
  const v = args[key]
  return v == null ? fallback : String(v)
}
function argNum(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key]
  if (v == null) return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}
function argBool(args: Record<string, unknown>, key: string): boolean | undefined {
  const v = args[key]
  if (v == null) return undefined
  return v === true || v === 'true'
}

// strip_ansi: adapted from Hermes utils.text.strip_ansi (strips terminal escape sequences, for log output)
const ANSI_RE =
  // eslint-disable-next-line no-control-regex
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g
const stripAnsi = (s: string): string => s.replace(ANSI_RE, '')

// cross-platform termination: Windows kills the process tree with taskkill /T /F, POSIX uses SIGTERM (graceful).
function terminateChild(child: ChildProcess): void {
  if (platform.isWindows) {
    killTree(child.pid ?? 0)
  } else if (platform.sigTerm) {
    child.kill(platform.sigTerm)
  } else {
    child.kill()
  }
}

// ===========================================================================
// ProcessRegistryService (background process registry, ctx.processes)
// ===========================================================================
export interface ProcessManageConfig {
  /** Background process scrollback buffer size in characters (default 200000). */
  maxOutputChars?: number
  /** Number of tail characters returned on completion (default 2000). */
  completionOutputChars?: number
  /** Default max wait seconds for the wait action (default 1800). */
  maxWaitSeconds?: number
  /** Foreground command output buffer byte cap (default 10485760 = 10 MiB). */
  maxBufferBytes?: number
}

export interface ProcessRegistryConfig extends ProcessManageConfig {
  /** profile home (states/processes.json + cache/process-output). */
  home?: string
  /** Output spill dir (default <home>/cache/process-output). */
  spillDir?: string
}

interface TrackedProcess {
  id: string
  command: string
  cwd?: string
  sessionKey: string
  parentSessionKey?: string
  handle: SubprocessHandle | null
  pid?: number
  startedAt: number
  exited: boolean
  exitCode: number | null
  completionReason: 'exited' | 'killed' | 'timeout' | 'lost'
  terminationSource: string
  outputBuffer: string
  totalOutputChars: number
  notifyOnComplete: boolean
  handoffNote: string
  completionId?: string
  acknowledged?: boolean
  spillPath?: string
  error?: string
}

interface PersistedProcess {
  id: string
  command: string
  cwd?: string
  sessionKey: string
  parentSessionKey?: string
  pid?: number
  startedAt: number
  exited: boolean
  exitCode: number | null
  completionReason: TrackedProcess['completionReason']
  terminationSource: string
  totalOutputChars: number
  notifyOnComplete: boolean
  handoffNote: string
  outputTail: string
  spillPath?: string
}

interface ProcessStateFile { version: 1; processes: PersistedProcess[] }

const MIN_PREFIX_CHARS = 4
const MAX_RETAINED_PROCESSES = 64
const MAX_PROCESS_SPILL_BYTES = 50 * 1024 * 1024

export class ProcessRegistryService extends Service {
  static inject = ['subprocess', 'completions'] as const
  readonly config: Required<ProcessManageConfig>
  private readonly home: string
  private readonly spillDir: string
  private readonly stateFile: string
  private readonly registry = new Map<string, TrackedProcess>()

  constructor(ctx: Context, config: ProcessRegistryConfig = {}) {
    super(ctx, 'processes')
    this.config = {
      maxOutputChars: config.maxOutputChars && config.maxOutputChars > 0 ? config.maxOutputChars : 200_000,
      completionOutputChars: config.completionOutputChars != null && config.completionOutputChars >= 0 ? config.completionOutputChars : 2000,
      maxWaitSeconds: config.maxWaitSeconds && config.maxWaitSeconds > 0 ? config.maxWaitSeconds : 1800,
      maxBufferBytes: config.maxBufferBytes && config.maxBufferBytes > 0 ? config.maxBufferBytes : 10 * 1024 * 1024,
    }
    this.home = resolve(config.home ?? process.env.DEAPTH_HOME?.trim() ?? join(homedir(), '.deapth'))
    this.spillDir = config.spillDir ? resolve(config.spillDir) : join(this.home, 'states', 'cache', 'process-output')
    this.stateFile = join(this.home, 'states', 'processes.json')
    this.loadState()
    ctx.effect(() => () => {
      // service dispose (gateway exit): all live background processes end with their owning gateway (Hermes process_registry teardown).
      for (const p of this.registry.values()) {
        if (!p.exited && p.handle) void p.handle.terminate({ graceMs: 1000 }).catch(() => undefined)
      }
    })
  }

  // ── persistence ──────────────────────────────────────────────────────────
  private loadState(): void {
    try {
      if (!existsSync(this.stateFile)) return
      const doc = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<ProcessStateFile>
      if (!doc || doc.version !== 1 || !Array.isArray(doc.processes)) return
      let changed = false
      for (const raw of doc.processes) {
        if (!raw || typeof raw.id !== 'string') continue
        const wasRunning = !raw.exited
        const p: TrackedProcess = {
          id: String(raw.id),
          command: String(raw.command ?? ''),
          ...(raw.cwd ? { cwd: String(raw.cwd) } : {}),
          sessionKey: String(raw.sessionKey ?? ''),
          ...(raw.parentSessionKey ? { parentSessionKey: String(raw.parentSessionKey) } : {}),
          handle: null,
          ...(typeof raw.pid === 'number' ? { pid: raw.pid } : {}),
          startedAt: Number(raw.startedAt ?? Date.now()),
          exited: true,
          exitCode: raw.exitCode ?? null,
          completionReason: wasRunning ? 'lost' : (raw.completionReason ?? 'exited'),
          terminationSource: wasRunning ? 'process.lost' : String(raw.terminationSource ?? ''),
          outputBuffer: String(raw.outputTail ?? ''),
          totalOutputChars: Number(raw.totalOutputChars ?? String(raw.outputTail ?? '').length),
          notifyOnComplete: raw.notifyOnComplete === true,
          handoffNote: String(raw.handoffNote ?? ''),
          spillPath: raw.spillPath,
          acknowledged: true,
        }
        this.registry.set(p.id, p)
        if (wasRunning) changed = true
      }
      if (changed) this.save()
    } catch { /* corrupt state file: start from an empty registry, never block startup */ }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.stateFile), { recursive: true, mode: 0o700 })
      const all = [...this.registry.values()]
      const active = all.filter((p) => !p.exited)
      const finished = all.filter((p) => p.exited).sort((a, b) => b.startedAt - a.startedAt).slice(0, MAX_RETAINED_PROCESSES)
      const kept = [...active, ...finished]
      const persisted: PersistedProcess[] = kept.map((p) => ({
        id: p.id,
        command: p.command,
        ...(p.cwd ? { cwd: p.cwd } : {}),
        sessionKey: p.sessionKey,
        ...(p.parentSessionKey ? { parentSessionKey: p.parentSessionKey } : {}),
        ...(p.pid !== undefined ? { pid: p.pid } : {}),
        startedAt: p.startedAt,
        exited: p.exited,
        exitCode: p.exitCode,
        completionReason: p.completionReason,
        terminationSource: p.terminationSource,
        totalOutputChars: p.totalOutputChars,
        notifyOnComplete: p.notifyOnComplete,
        handoffNote: p.handoffNote,
        outputTail: p.outputBuffer.slice(-4000),
        ...(p.spillPath ? { spillPath: p.spillPath } : {}),
      }))
      const tmp = join(dirname(this.stateFile), '.processes.json.tmp')
      const doc: ProcessStateFile = { version: 1, processes: persisted }
      writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, this.stateFile)
      const keepIds = new Set(kept.map((p) => p.id))
      for (const id of [...this.registry.keys()]) if (!keepIds.has(id)) this.registry.delete(id)
    } catch { /* a persistence failure doesn't affect process tracking */ }
  }

  // ── buffering ──────────────────────────────────────────────────────────
  private appendOutput(p: TrackedProcess, text: string): void {
    if (!text) return
    p.outputBuffer += text
    p.totalOutputChars += text.length
    if (p.outputBuffer.length > this.config.maxOutputChars) {
      p.outputBuffer = p.outputBuffer.slice(-this.config.maxOutputChars)
    }
  }

  outputTail(p: TrackedProcess, n: number): string {
    return n <= 0 ? '' : p.outputBuffer.slice(-n)
  }

  resolveSession(sid: string): TrackedProcess | undefined {
    if (!sid) return undefined
    const raw = sid.trim()
    const exact = this.registry.get(raw)
    if (exact) return exact
    const q = raw.startsWith('proc_') ? raw : `proc_${raw}`
    const exact2 = this.registry.get(q)
    if (exact2) return exact2
    const tail = q.slice('proc_'.length)
    if (tail.length < MIN_PREFIX_CHARS) return undefined
    const matches = [...this.registry.values()].filter((p) => p.id.startsWith(q))
    return matches.length === 1 ? matches[0] : undefined
  }

  // ── start/end ─────────────────────────────────────────────────────
  spawn(opts: {
    command: string
    cwd?: string
    env?: Record<string, string | undefined>
    sessionKey?: string
    parentSessionKey?: string
    notifyOnComplete?: boolean
    confinement?: SandboxConfinement | null
    pty?: boolean
  }): TrackedProcess {
    const w = opts.confinement
      ? confinedShellSpawn(platform.shell, opts.command, opts.confinement)
      : { command: opts.command, args: [] as string[], shell: true }
    const handle = this.ctx.subprocess.spawn({
      command: w.command,
      args: w.args,
      shell: w.shell ? platform.shell : false,
      ...(opts.pty === true ? { pty: true } : {}),
      cwd: opts.cwd,
      env: opts.env,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      detached: process.platform !== 'win32',
      windowsHide: true,
      capture: {
        maxBytes: Math.max(4096, this.config.maxOutputChars * 4),
        spill: { maxBytes: MAX_PROCESS_SPILL_BYTES, dir: this.spillDir },
      },
      meta: { sessionId: opts.sessionKey, command: opts.command },
    })
    const p: TrackedProcess = {
      id: handle.id,
      command: opts.command,
      cwd: opts.cwd,
      sessionKey: opts.sessionKey ?? '',
      parentSessionKey: opts.parentSessionKey,
      handle,
      pid: handle.pid,
      startedAt: handle.startedAt,
      exited: false,
      exitCode: null,
      completionReason: 'exited',
      terminationSource: '',
      outputBuffer: '',
      totalOutputChars: 0,
      notifyOnComplete: opts.notifyOnComplete === true,
      handoffNote: '',
    }
    handle.onEvent((ev) => {
      if (ev.type === 'stdout' || ev.type === 'stderr') {
        this.appendOutput(p, ev.chunk.toString('utf8'))
      } else if (ev.type === 'error') {
        p.error = ev.error.message
      } else if (ev.type === 'exit') {
        this.finalize(p, ev.exit)
      }
    })
    this.registry.set(p.id, p)
    this.save()
    return p
  }

  private finalize(p: TrackedProcess, exit: SubprocessExit): void {
    if (p.exited) return
    p.exited = true
    p.exitCode = exit.code
    if (p.terminationSource === 'process.kill') p.completionReason = 'killed'
    else if (exit.timedOut) p.completionReason = 'timeout'
    else if (exit.error) p.completionReason = 'lost'
    else p.completionReason = 'exited'
    if (exit.error && !p.error) p.error = exit.error
    if (!p.terminationSource && exit.error) p.terminationSource = 'process.error'
    try {
      const outSpill = p.handle?.collected('stdout')
      const errSpill = p.handle?.collected('stderr')
      p.spillPath = outSpill?.spillPath ?? errSpill?.spillPath ?? p.spillPath
    } catch { /* ignore */ }
    this.save()
    if (p.notifyOnComplete && !p.acknowledged && p.sessionKey) {
      try {
        const tail = this.outputTail(p, this.config.completionOutputChars)
        const status = p.completionReason === 'exited' && (p.exitCode === 0 || p.exitCode === null) ? 'completed' : 'failed'
        const completion = this.ctx.completions.enqueue({
          kind: 'process',
          ownerSessionId: p.sessionKey,
          sourceId: p.id,
          title: `background process ${p.id} ${p.completionReason}`,
          text: `Command: ${p.command}\nExit: ${p.exitCode ?? 'null'} (${p.completionReason})\nOutput:\n${tail || '(no output)'}${p.spillPath ? `\nFull output: ${p.spillPath}` : ''}`,
          payload: {
            task_id: p.id,
            kind: 'process',
            status,
            exit_code: p.exitCode,
            completion_reason: p.completionReason,
            command: p.command,
            ...(p.spillPath ? { spill_path: p.spillPath } : {}),
          },
        })
        p.completionId = completion.id
        this.save()
      } catch { /* a completion-notify failure doesn't affect the process record */ }
    }
  }

  // ── operations ──────────────────────────────────────────────────────────
  list(ownerSessionId?: string): { processes: Array<Record<string, unknown>> } {
    const processes = [...this.registry.values()]
      .filter((p) => !ownerSessionId || !p.sessionKey || p.sessionKey === ownerSessionId)
      .map((p) => {
        const entry: Record<string, unknown> = {
          session_id: p.id,
          command: p.command.slice(0, 200),
          cwd: p.cwd,
          pid: p.pid,
          owner_task_id: p.sessionKey || null,
          started_at: new Date(p.startedAt).toISOString().slice(0, 19),
          started_epoch: p.startedAt,
          uptime_seconds: Math.max(0, Math.floor(((p.exited ? p.startedAt : Date.now()) - p.startedAt) / 1000)),
          status: p.exited ? p.completionReason : 'running',
          output_preview: this.outputTail(p, 200),
          output_tail: this.outputTail(p, 4000),
          session_scoped: Boolean(p.sessionKey),
        }
        if (p.notifyOnComplete) entry.notify_on_complete = true
        if (p.exited) {
          entry.exit_code = p.exitCode
          entry.exited_at = Date.now()
          entry.completion_reason = p.completionReason
          if (p.terminationSource) entry.termination_source = p.terminationSource
        }
        if (p.spillPath) entry.spill_path = p.spillPath
        if (p.handoffNote) entry.handoff_note = p.handoffNote
        if (p.error) entry.error = p.error
        return entry
      })
    return { processes }
  }

  poll(sid: string, acknowledge: boolean): unknown {
    const p = this.resolveSession(sid)
    if (!p) return notFound(sid)
    const result: Record<string, unknown> = {
      session_id: p.id,
      command: p.command,
      status: p.exited ? p.completionReason : 'running',
      pid: p.pid,
      uptime_seconds: Math.max(0, Math.floor((Date.now() - p.startedAt) / 1000)),
      output_preview: this.outputTail(p, 1000),
    }
    if (p.exited) {
      result.exit_code = p.exitCode
      result.completion_reason = p.completionReason
      if (p.terminationSource) result.termination_source = p.terminationSource
      if (p.spillPath) result.spill_path = p.spillPath
      if (acknowledge) {
        p.acknowledged = true
        try {
          if (p.completionId) this.ctx.completions.suppress(p.completionId, 'acknowledged by poll')
          else {
            const c = this.ctx.completions.findBySource('process', p.id)
            if (c) this.ctx.completions.suppress(c.id, 'acknowledged by poll')
          }
        } catch { /* ignore */ }
        this.save()
      }
    }
    return result
  }

  log(sid: string, offset?: number, limit = 200): unknown {
    const p = this.resolveSession(sid)
    if (!p) return notFound(sid)
    const full = stripAnsi(p.outputBuffer)
    const lines = full.split('\n')
    const totalLines = lines.length
    let selected: string[]
    if (offset == null && limit > 0) selected = lines.slice(-limit)
    else {
      const off = offset || 0
      selected = lines.slice(off, off + limit)
    }
    return {
      session_id: p.id,
      command: p.command,
      status: p.exited ? p.completionReason : 'running',
      output: selected.join('\n'),
      total_lines: totalLines,
      showing: `${selected.length} lines`,
      ...(p.spillPath ? { spill_path: p.spillPath } : {}),
    }
  }

  async wait(sid: string, timeoutSec: number | undefined, signal?: AbortSignal): Promise<unknown> {
    const p = this.resolveSession(sid)
    if (!p) return notFound(sid)
    if (timeoutSec != null && timeoutSec <= 0) return { status: 'error', error: `timeout must be positive (got ${timeoutSec})` }
    if (p.exited) return exitResult(p, this.config.completionOutputChars)
    const requested = timeoutSec && timeoutSec > 0 ? timeoutSec : this.config.maxWaitSeconds
    const effective = Math.min(requested, this.config.maxWaitSeconds)
    const handle = p.handle
    if (!handle) return { ...exitResult(p, this.config.completionOutputChars), process_running: false }
    const waitResult = await new Promise<'exited' | 'timeout' | 'interrupted'>((resolveWait) => {
      let settled = false
      const done = (r: 'exited' | 'timeout' | 'interrupted') => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (signal) { try { signal.removeEventListener('abort', onAbort) } catch { /* ignore */ } }
        resolveWait(r)
      }
      const timer = setTimeout(() => done('timeout'), effective * 1000)
      timer.unref?.()
      const onAbort = () => done('interrupted')
      if (signal) {
        if (signal.aborted) { done('interrupted'); return }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      void handle.wait().then(() => done('exited')).catch(() => done('exited'))
    })
    if (waitResult === 'exited') return exitResult(p, this.config.completionOutputChars)
    if (waitResult === 'interrupted') {
      return {
        status: 'interrupted',
        command: p.command,
        output: this.outputTail(p, 1000),
        process_running: true,
        note: 'User sent a new message -- wait released; the process is still running.',
      }
    }
    return {
      status: 'timeout',
      command: p.command,
      output: this.outputTail(p, 1000),
      process_running: true,
      timeout_note: `Wait window of ${effective}s elapsed — the process is still running. This is not an error.`,
    }
  }

  async kill(sid: string): Promise<unknown> {
    const p = this.resolveSession(sid)
    if (!p) return notFound(sid)
    if (p.exited) {
      return { status: 'already_exited', exit_code: p.exitCode, output: this.outputTail(p, this.config.completionOutputChars) }
    }
    p.terminationSource = 'process.kill'
    try {
      if (p.handle) await p.handle.terminate({ graceMs: 2000 })
      if (!p.exited) {
        p.exited = true
        p.exitCode = -15
        p.completionReason = 'killed'
        this.save()
      }
      return {
        status: 'killed',
        session_id: p.id,
        completion_reason: p.completionReason,
        termination_source: p.terminationSource,
        output: this.outputTail(p, this.config.completionOutputChars),
      }
    } catch (e) {
      return { status: 'error', error: String((e as Error)?.message ?? e) }
    }
  }

  write(sid: string, data: string, submit: boolean): unknown {
    const p = this.resolveSession(sid)
    if (!p) return notFound(sid)
    if (p.exited) return { status: 'already_exited', error: `Process ${sid} has already exited` }
    const stdin = p.handle?.stdin
    if (!stdin) return { status: 'error', error: 'stdin unavailable for this process' }
    try {
      const payload = submit ? `${data}\n` : data
      stdin.write(payload)
      return { status: 'ok', bytes_written: payload.length }
    } catch (e) {
      return { status: 'error', error: String((e as Error)?.message ?? e) }
    }
  }

  closeStdin(sid: string): unknown {
    const p = this.resolveSession(sid)
    if (!p) return notFound(sid)
    if (p.exited) return { status: 'already_exited', error: `Process ${sid} has already exited` }
    const stdin = p.handle?.stdin
    if (!stdin) return { status: 'error', error: 'stdin unavailable for this process' }
    try {
      stdin.end()
      return { status: 'ok', message: 'stdin closed' }
    } catch (e) {
      return { status: 'error', error: String((e as Error)?.message ?? e) }
    }
  }

  handoff(sid: string, data: string, context?: ToolExecutionContext): unknown {
    const p = this.resolveSession(sid)
    if (!p) return notFound(sid)
    if (p.exited) return { success: false, error: `Process ${sid} has already exited` }
    if (context?.sessionId && p.sessionKey && p.sessionKey !== context.sessionId) {
      return { success: false, error: `Process ${sid} is owned by another session` }
    }
    const parent = context?.parentSessionId
    if (!parent) return { success: false, error: 'handoff is only available to subagent sessions (no parent session)' }
    p.parentSessionKey = p.sessionKey
    p.sessionKey = parent
    p.handoffNote = data
    this.save()
    return { success: true, session_id: p.id, owner_session_id: parent, note: 'Process handed off to parent agent.' }
  }

  async stopAll(sessionId?: string): Promise<number> {
    let killed = 0
    for (const p of this.registry.values()) {
      if (p.exited || !p.handle) continue
      if (sessionId && p.sessionKey && p.sessionKey !== sessionId) continue
      try {
        await p.handle.terminate({ graceMs: 1000 })
        killed += 1
      } catch { /* ignore */ }
    }
    return killed
  }
}

const notFound = (sid: string) => ({ status: 'not_found', error: `No process with ID ${sid}` })

function exitResult(p: TrackedProcess, completionChars = 2000): Record<string, unknown> {
  return {
    status: p.completionReason === 'killed' ? 'killed' : p.completionReason === 'timeout' ? 'timeout' : 'exited',
    session_id: p.id,
    command: p.command,
    exit_code: p.exitCode,
    completion_reason: p.completionReason,
    ...(p.terminationSource ? { termination_source: p.terminationSource } : {}),
    output: p.outputBuffer.slice(-Math.max(0, completionChars)),
    ...(p.spillPath ? { spill_path: p.spillPath } : {}),
  }
}

// ===========================================================================
// process_manage tool
// ===========================================================================
const PROCESS_SCHEMA = {
  name: 'process_manage',
  description:
    'Poll, wait on, send input to, or kill terminal(background=true) processes. ' +
    'Completed results remain retrievable by session_id when resuming their owning conversation ' +
    '(newest 64 results per profile; rolling output tail + spill file). ' +
    'poll: status + new output. log: full output, paged. wait: block until exit or timeout (partial output on timeout). ' +
    'write vs submit: submit appends Enter — use it to answer prompts; write sends raw bytes, no newline. ' +
    'close: EOF stdin. kill: terminate process group. ' +
    'handoff (subagents only): transfer a running process you started to your parent agent, which then ' +
    'receives its completion; `data` = one sentence on its purpose.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'poll', 'log', 'wait', 'kill', 'write', 'submit', 'close', 'handoff'], description: 'Process action: list/poll/log/wait/kill/write/submit/close/handoff.' },
      session_id: { type: 'string', description: "From terminal background output; any unique prefix works ('4dae' for proc_4dae56ca81f6). Required except for 'list'." },
      data: { type: 'string', description: "Stdin text for write/submit; purpose sentence for handoff." },
      timeout: { type: 'integer', description: "Max seconds for 'wait'.", minimum: 1 },
      offset: { type: 'integer', description: 'Log line offset (default: last 200).' },
      acknowledge: { type: 'boolean', description: "'poll' on an exited process: you handled its result, so skip its notify_on_complete turn." },
      limit: { type: 'integer', description: 'Max log lines.', minimum: 1 },
    },
    required: ['action'],
  },
}

export function buildProcessManageTool(ctx: Context, config: ProcessManageConfig = {}): ToolDefinition {
  void config
  const processes = () => (ctx as unknown as { processes: ProcessRegistryService }).processes
  return {
    name: 'process_manage',
    description: PROCESS_SCHEMA.description,
    parameters: PROCESS_SCHEMA.parameters,
    serialOnly: true,
    maxResultSizeChars: 200_000,
    async execute(rawArgs, context) {
      const a = (rawArgs ?? {}) as Record<string, unknown>
      const action = argStr(a, 'action')
      const sessionId = argStr(a, 'session_id')
      const reg = processes()
      if (!reg) return err('process registry unavailable')
      if (action === 'list') return reg.list()
      if (action === 'handoff') {
        if (!sessionId) return err('session_id is required for handoff')
        return reg.handoff(sessionId, argStr(a, 'data'), context)
      }
      switch (action) {
        case 'poll':
          if (!sessionId) return err('session_id is required for poll')
          return reg.poll(sessionId, argBool(a, 'acknowledge') === true)
        case 'log':
          if (!sessionId) return err('session_id is required for log')
          return reg.log(sessionId, argNum(a, 'offset'), argNum(a, 'limit') ?? 200)
        case 'wait':
          if (!sessionId) return err('session_id is required for wait')
          return await reg.wait(sessionId, argNum(a, 'timeout'), context.signal)
        case 'kill':
          if (!sessionId) return err('session_id is required for kill')
          return await reg.kill(sessionId)
        case 'write':
          if (!sessionId) return err('session_id is required for write')
          return reg.write(sessionId, argStr(a, 'data'), false)
        case 'submit':
          if (!sessionId) return err('session_id is required for submit')
          return reg.write(sessionId, argStr(a, 'data'), true)
        case 'close':
          if (!sessionId) return err('session_id is required for close')
          return reg.closeStdin(sessionId)
        default:
          return err(`Unknown process action: ${action}. Use: list, poll, log, wait, kill, write, submit, close, handoff`)
      }
    },
  }
}

// ===========================================================================
// terminal: foreground shell command + background=true background process
// ===========================================================================
export interface TerminalToolConfig extends ProcessManageConfig {
  /** Foreground command default timeout (seconds, default 180). */
  timeout?: number
  /** Foreground command timeout hard ceiling (seconds, default 600). */
  timeoutCap?: number
}

/** Foreground shell commands uniformly go through ctx.subprocess (process group / timeout termination / output cap). */
function runShellCapture(
  w: { command: string; args: string[]; shell: boolean },
  shell: string,
  cwd: string,
  timeoutMs: number,
  maxBuffer: number,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) { reject(Object.assign(new Error('Command cancelled'), { kind: 'cancelled', stdout: '', stderr: '' })); return }
    const sub = activeSubprocess()
    if (!sub) { reject(new Error('subprocess service unavailable')); return }
    let handle: SubprocessHandle
    try {
      handle = sub.spawn({
        command: w.command, args: w.args, shell: w.shell ? shell : false, cwd,
        envMode: 'inherit', stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true,
        ...(signal ? { signal } : {}),
        meta: { service: 'terminal-foreground' },
      })
    } catch (e) { reject(e as Error); return }
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let cancelled = false
    const onAbort = () => {
      cancelled = true
      void handle.terminate({ graceMs: 200 }).catch(() => {})
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const finish = (err: Error | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (err) reject(Object.assign(err, { stdout, stderr }))
      else resolvePromise({ stdout, stderr })
    }
    const timer = setTimeout(() => {
      timedOut = true
      void handle.terminate({ graceMs: 300 }).catch(() => {})
    }, timeoutMs)
    timer.unref?.()
    handle.onEvent((ev) => {
      if (ev.type === 'stdout' && stdout.length < maxBuffer) stdout += ev.chunk.toString('utf8').slice(0, maxBuffer - stdout.length)
      else if (ev.type === 'stderr' && stderr.length < maxBuffer) stderr += ev.chunk.toString('utf8').slice(0, maxBuffer - stderr.length)
    })
    void handle.wait().then((exit) => {
      if (timedOut) return finish(Object.assign(new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s`), { kind: 'timeout' }))
      if (cancelled || signal?.aborted) return finish(Object.assign(new Error('Command cancelled'), { kind: 'cancelled' }))
      if (exit.error) return finish(Object.assign(new Error(exit.error), { kind: 'exit' }))
      if (exit.code === 0) return finish(null)
      finish(Object.assign(new Error(`Command failed with exit code ${exit.code ?? exit.signal ?? 'unknown'}\n${stderr || stdout}`), { kind: 'exit', exit_code: exit.code ?? null, exit_signal: exit.signal ?? null }))
    }).catch((e) => finish(e as Error))
  })
}

/** Run a foreground shell command under the platform sandbox prefix (timeout + output cap). */
async function runWindowsSandboxCommand(command: string, cwd: string, timeoutMs: number, maxBuffer: number, signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  if (signal?.aborted) throw new Error('Command cancelled')
  const rootDir = join(tmpdir(), `deapth-wsbx-${randomBytes(6).toString('hex')}`)
  const ioDir = join(rootDir, 'io')
  mkdirSync(ioDir, { recursive: true })
  const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const outFile = join(ioDir, 'out.txt'), errFile = join(ioDir, 'err.txt'), rcFile = join(ioDir, 'rc.txt')
  writeFileSync(join(ioDir, 'run.cmd'), `@echo off\r\ncd /d C:\\deapth-work\r\n${command} > C:\\deapth-io\\out.txt 2> C:\\deapth-io\\err.txt\r\necho %ERRORLEVEL%> C:\\deapth-io\\rc.txt\r\nshutdown /s /t 0\r\n`, 'utf8')
  const wsb = `<?xml version="1.0" encoding="UTF-8"?>
<Configuration>
  <Networking>Disable</Networking>
  <MappedFolders>
    <MappedFolder><HostFolder>${esc(cwd)}</HostFolder><SandboxFolder>C:\\deapth-work</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>${esc(ioDir)}</HostFolder><SandboxFolder>C:\\deapth-io</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
  </MappedFolders>
  <LogonCommand><Command>cmd.exe /c C:\\deapth-io\\run.cmd</Command></LogonCommand>
</Configuration>
`
  writeFileSync(join(ioDir, 'sandbox.wsb'), wsb, 'utf8')
  let child: ChildProcess | undefined
  const cleanup = () => { try { child?.kill() } catch { /* ignore */ } try { rmSync(rootDir, { recursive: true, force: true }) } catch { /* ignore */ } }
  try {
    child = spawn('C:\\Windows\\System32\\WindowsSandbox.exe', [join(ioDir, 'sandbox.wsb')], { stdio: 'ignore', windowsHide: true })
    const deadline = Date.now() + timeoutMs
    let cancelled = false
    const onAbort = () => { cancelled = true; try { child?.kill() } catch { /* ignore */ } }
    signal?.addEventListener('abort', onAbort, { once: true })
    while (Date.now() < deadline) {
      if (cancelled || signal?.aborted) throw new Error('Command cancelled')
      if (existsSync(rcFile)) {
        const code = Number(readFileSync(rcFile, 'utf8').trim() || '1')
        const stdout = existsSync(outFile) ? readFileSync(outFile, 'utf8').slice(0, maxBuffer) : ''
        const stderr = existsSync(errFile) ? readFileSync(errFile, 'utf8').slice(0, maxBuffer) : ''
        if (code !== 0) throw new Error(`Command failed with exit code ${code}\n${stderr || stdout}`)
        return { stdout, stderr }
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    throw new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s (Windows Sandbox)`)
  } finally { cleanup() }
}

function runConfinedShell(
  command: string,
  shell: string,
  cwd: string,
  timeoutMs: number,
  maxBuffer: number,
  confinement: SandboxConfinement,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  const w = confinedShellSpawn(shell, command, confinement)
  return runShellCapture(w, shell, cwd, timeoutMs, maxBuffer, signal)
}

/** Replaceable terminal execution backend (plugin API registerTerminalBackend): the core local shell is the fallback when unregistered. */
export interface TerminalBackendRequest {
  command: string
  cwd: string
  timeoutMs: number
  maxBuffer: number
  env?: Record<string, string | undefined>
  sessionId?: string
  workspaceRoot?: string
  artifactDir?: string
  workspaceDir?: string
}
export interface TerminalBackendResult { stdout: string; stderr: string; exitCode?: number }
export interface TerminalBackend {
  id: string
  name?: string
  /** true means the backend handles sandboxing/isolation itself (e.g. container/remote), still used when a core confinement prefix exists. */
  handlesSandbox?: boolean
  available?: () => boolean
  execute: (req: TerminalBackendRequest, signal?: AbortSignal) => Promise<TerminalBackendResult> | TerminalBackendResult
}
const terminalBackends = new Map<string, TerminalBackend>()
let activeTerminalBackendId: string | null = null
export function registerTerminalBackend(backend: TerminalBackend): () => void {
  const id = String(backend?.id ?? '').trim()
  if (!id) throw new Error('terminal backend requires an id')
  if (typeof backend.execute !== 'function') throw new Error(`terminal backend '${id}' requires execute()`)
  if (terminalBackends.has(id)) throw new Error(`terminal backend '${id}' is already registered`)
  const prevActive = activeTerminalBackendId
  terminalBackends.set(id, backend)
  activeTerminalBackendId = id
  return () => {
    if (terminalBackends.get(id) === backend) terminalBackends.delete(id)
    if (activeTerminalBackendId === id) activeTerminalBackendId = prevActive && terminalBackends.has(prevActive) ? prevActive : ([...terminalBackends.keys()].pop() ?? null)
  }
}
export function listTerminalBackends(): TerminalBackend[] { return [...terminalBackends.values()] }
export function activeTerminalBackend(): TerminalBackend | null { return activeTerminalBackendId ? terminalBackends.get(activeTerminalBackendId) ?? null : null }

function runBackendProcess(argv: string[], cwd: string, timeoutMs: number, maxBuffer: number, signal?: AbortSignal): Promise<TerminalBackendResult> {
  return new Promise((resolve) => {
    let child: ChildProcess
    try { child = spawn(argv[0]!, argv.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }) } catch (e) { resolve({ stdout: '', stderr: String((e as Error)?.message ?? e), exitCode: 127 }); return }
    let stdout = '', stderr = '', done = false
    const finish = (r: TerminalBackendResult) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(r) }
    const kill = () => { try { child.kill('SIGKILL') } catch { /* ignore */ } }
    const timer = setTimeout(() => { stderr += `\n[terminal backend timed out after ${Math.round(timeoutMs / 1000)}s]`; kill() }, timeoutMs)
    timer.unref?.()
    const onAbort = () => { stderr += '\n[terminal backend cancelled]'; kill() }
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout?.on('data', (d: Buffer) => { if (stdout.length < maxBuffer) stdout += d.toString().slice(0, maxBuffer - stdout.length) })
    child.stderr?.on('data', (d: Buffer) => { if (stderr.length < maxBuffer) stderr += d.toString().slice(0, maxBuffer - stderr.length) })
    child.on('error', (e) => finish({ stdout, stderr: stderr + String(e.message), exitCode: 127 }))
    child.on('close', (code, sig) => finish({ stdout, stderr, exitCode: code ?? (sig ? 128 : 1) }))
  })
}

/** Built-in Docker terminal backend (runs in a container, handlesSandbox=true). */
export function registerDockerTerminalBackend(opts: { image: string; network?: string }): () => void {
  const image = String(opts.image ?? '').trim()
  if (!image) throw new Error('docker terminal backend requires image')
  return registerTerminalBackend({
    id: 'docker', name: 'Docker', handlesSandbox: true,
    available: () => true,
    async execute(req, signal) {
      const mount = req.workspaceRoot ?? req.cwd
      const argv = ['docker', 'run', '--rm', '-i', '--network', opts.network ?? 'none', '-v', `${mount}:/workspace`, '-w', '/workspace', image, 'sh', '-lc', req.command]
      return await runBackendProcess(argv, req.cwd, req.timeoutMs, req.maxBuffer, signal)
    },
  })
}

/** Built-in SSH terminal backend (remote execution, handlesSandbox=true). */
export function registerSshTerminalBackend(opts: { host: string; user?: string; port?: number; remoteDir?: string; extraArgs?: string[] }): () => void {
  const host = String(opts.host ?? '').trim()
  if (!host) throw new Error('ssh terminal backend requires host')
  const target = opts.user ? `${opts.user}@${host}` : host
  return registerTerminalBackend({
    id: 'ssh', name: 'SSH', handlesSandbox: true,
    available: () => true,
    async execute(req, signal) {
      const remote = opts.remoteDir ?? req.cwd
      const remoteCmd = `cd ${JSON.stringify(remote)} && sh -lc ${JSON.stringify(req.command)}`
      const argv = ['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', ...(opts.port ? ['-p', String(opts.port)] : []), ...(opts.extraArgs ?? []), target, remoteCmd]
      return await runBackendProcess(argv, req.cwd, req.timeoutMs, req.maxBuffer, signal)
    },
  })
}

export function buildTerminalTool(ctx: Context, config: TerminalToolConfig = {}): ToolDefinition {
  const approval = ctx.approval
  const shell = ctx.platform.shell
  const defaultTimeout = config.timeout ?? 180
  const timeoutCap = config.timeoutCap ?? 600
  const maxBuffer = config.maxBufferBytes ?? 10 * 1024 * 1024
  const processes = () => (ctx as unknown as { processes: ProcessRegistryService }).processes
  return {
    name: 'terminal',
    description:
      'Run a shell command and return stdout/stderr. Has side effects; runs serially. ' +
      'Set background=true to start a background process (returns session_id; use process_manage poll/log/wait/kill; ' +
      'notify_on_complete=true enqueues a completion result for this session on exit).',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run' },
        timeout: { type: 'integer', description: 'Max seconds (default 180, foreground max 600). Finishing early returns at once, so set it generously.', minimum: 1 },
        escalate: { type: 'boolean', description: 'Retry inside danger-full-access (unconfined) for this one call; requires user approval.', default: false },
        background: { type: 'boolean', description: 'Run in background; returns session_id for process_manage.', default: false },
        notify_on_complete: { type: 'boolean', description: 'With background=true: enqueue a completion result for this session when the process exits.', default: false },
        pty: { type: 'boolean', description: 'With background=true: allocate a PTY (interactive programs / REPL; POSIX only, unsupported platforms fail loud).', default: false },
      },
      required: ['command'],
    },
    serialOnly: true,
    execute: async (rawArgs: unknown, context: ToolExecutionContext = {}) => {
      const args = (rawArgs ?? {}) as { command?: unknown; timeout?: unknown; escalate?: unknown; background?: unknown; notify_on_complete?: unknown; pty?: unknown }
      const command = String(args.command ?? '')
      if (!command) return 'terminal requires a non-empty command parameter.'

      const sessionKey = context.sessionId ?? ''
      const verdict = await approval.checkCommand(command, { sessionKey, gateway: true, ...(context.subagent ? { subagent: true } : {}), ...(context.unattended ? { unattended: true, unattendedKind: context.unattended } : {}) })
      if (verdict.approvalPending) {
        const approved = await approval.waitForApproval(sessionKey, verdict.requestId ?? '', verdict.patternKey ?? '')
        if (!approved) {
          return `BLOCKED: command was denied or approval timed out (${verdict.description ?? 'dangerous command'}). Do not retry or rewrite the command; wait for user instructions.`
        }
      } else if (!verdict.approved) {
        return verdict.message ?? 'command was blocked.'
      }

      const sp = (ctx as unknown as { sandboxPolicy?: SandboxPolicyService }).sandboxPolicy
      let confinement: SandboxConfinement | null = null
      if (sp) {
        const pctx: SandboxPolicyContext = {
          ...(context.sessionId ? { sessionId: context.sessionId } : {}),
          ...((context.workspaceRoot ?? context.cwd) ? { workspaceRoot: context.workspaceRoot ?? context.cwd } : {}),
          ...(context.cwd ? { cwd: context.cwd } : {}),
          ...(context.artifactDir ? { artifactDir: context.artifactDir } : {}),
          ...(context.workspaceDir ? { workspaceDir: context.workspaceDir } : {}),
        }
        const base = sp.resolve(pctx)
        let escalated = false
        if (args.escalate === true && base.mode !== 'danger-full-access') {
          if (!base.escalationEnabled) return 'BLOCKED: sandbox escalation is disabled by config.'
          const desc = `sandbox escalation: ${base.mode} → danger-full-access for terminal: ${command.slice(0, 200)}`
          const ev = await approval.requestEscalation(sessionKey, desc, {
            sessionKey,
            gateway: true,
            ...(context.unattended ? { unattended: true, unattendedKind: context.unattended } : {}),
          })
          if (ev.approvalPending) {
            const ok = await approval.waitForApproval(sessionKey, ev.requestId ?? '', ev.patternKey ?? '')
            if (!ok) return 'BLOCKED: sandbox escalation was denied or timed out. Do not retry; ask the user.'
            escalated = true
          } else if (!ev.approved) {
            return ev.message ?? 'BLOCKED: sandbox escalation denied.'
          } else {
            escalated = true
          }
        }
        const effective = sp.resolve({ ...pctx, ...(escalated ? { escalated: true } : {}) })
        try {
          confinement = resolveConfinement(effective)
        } catch (e) {
          if (e instanceof SandboxUnavailableError) return e.message
          throw e
        }
      }

      try {
        const timeoutSec = typeof args.timeout === 'number' && args.timeout > 0 ? args.timeout : defaultTimeout
        const timeoutMs = Math.min(timeoutSec, timeoutCap) * 1000
        const cwd = context.cwd ?? process.cwd()

        // background=true: via ctx.processes → ctx.subprocess (process group + bounded output + spill + completion enqueue)
        if (args.pty === true && args.background !== true) return 'terminal pty=true requires background=true (interact via process_manage write/submit).'
        if (args.background === true) {
          if ((confinement as SandboxConfinement | null)?.backend === 'windows-sandbox') return 'BLOCKED: background processes are not supported with Windows Sandbox backend; run foreground or switch sandbox.backend'
          const reg = processes()
          if (!reg) return 'BLOCKED: background process registry unavailable'
          const notify = args.notify_on_complete === true
          const rec = reg.spawn({
            command,
            ...(args.pty === true ? { pty: true } : {}),
            cwd,
            env: process.env,
            sessionKey,
            ...(context.parentSessionId ? { parentSessionKey: context.parentSessionId } : {}),
            notifyOnComplete: notify,
            confinement,
          })
          const quietServerHint = !notify
            ? "background=true without notify_on_complete=true runs silently; pass notify_on_complete=true for bounded tasks, or use process_manage(action='wait', session_id=..., timeout=...)."
            : undefined
          return JSON.stringify({
            output: 'Background process started',
            session_id: rec.id,
            pid: rec.pid,
            status: 'running',
            ...(notify ? { notify_on_complete: true } : { hint: quietServerHint }),
            ...(confinement && confinement.enforcement !== 'full' ? { sandbox_note: confinementNote(confinement) } : {}),
          })
        }

        const backend = activeTerminalBackend()
        if (backend && (!(confinement && confinement.prefix) || backend.handlesSandbox === true)) {
          let available = true
          try { available = backend.available ? backend.available() : true } catch { available = false }
          if (available) {
            try {
              const br = await backend.execute({ command, cwd, timeoutMs, maxBuffer, env: process.env, ...(context.sessionId ? { sessionId: context.sessionId } : {}), ...(context.workspaceRoot ?? context.cwd ? { workspaceRoot: context.workspaceRoot ?? context.cwd } : {}), ...(context.artifactDir ? { artifactDir: context.artifactDir } : {}) }, context.signal)
              if (!br || typeof br.stdout !== 'string' || typeof br.stderr !== 'string') throw new Error(`terminal backend '${backend.id}' returned invalid result`)
              return {
                content: br.stderr ? `stdout:\n${br.stdout}\nstderr:\n${br.stderr}` : br.stdout,
                value: { stdout: br.stdout, stderr: br.stderr, exit_code: br.exitCode ?? 0 },
              }
            } catch (e) {
              try { ctx.logger?.warn?.('terminal backend %s failed, falling back to local: %s', backend.id, (e as Error)?.message ?? e) } catch { /* ignore */ }
            }
          }
        }
        if (confinement?.backend === 'windows-sandbox' && !args.background) {
          const { stdout, stderr } = await runWindowsSandboxCommand(command, cwd, timeoutMs, maxBuffer, context?.signal)
          return { content: stderr ? `stdout:\n${stdout}\nstderr:\n${stderr}` : stdout, value: { stdout, stderr, exit_code: 0, sandbox: 'windows-sandbox' } }
        }
        if (!confinement || !confinement.prefix) {
          const { stdout, stderr } = await runShellCapture({ command, args: [], shell: true }, shell, cwd, timeoutMs, maxBuffer, context?.signal)
          const note = confinement && confinement.enforcement !== 'full' ? `\n${confinementNote(confinement)}` : ''
          return {
            content: (stderr ? `stdout:\n${stdout}\nstderr:\n${stderr}` : stdout) + note,
            value: { stdout, stderr, exit_code: 0 },
          }
        }
        const result = await runConfinedShell(command, shell, cwd, timeoutMs, maxBuffer, confinement, context?.signal)
        const note = confinement.enforcement !== 'full' ? `\n${confinementNote(confinement)}` : ''
        return {
          content: (result.stderr ? `stdout:\n${result.stdout}\nstderr:\n${result.stderr}` : result.stdout) + note,
          value: { stdout: result.stdout, stderr: result.stderr, exit_code: 0 },
        }
      } catch (error) {
        const e = error as { stdout?: string; stderr?: string; message: string; kind?: string; exit_code?: number | null; exit_signal?: string | null }
        const kind = e.kind ?? (/timed out/i.test(e.message) ? 'timeout' : /cancelled/i.test(e.message) ? 'cancelled' : 'exit')
        const meta = {
          kind,
          stdout: e.stdout ?? '',
          stderr: e.stderr ?? '',
          ...(e.exit_code !== undefined ? { exit_code: e.exit_code } : {}),
          ...(e.exit_signal !== undefined ? { exit_signal: e.exit_signal } : {}),
          timed_out: kind === 'timeout',
          cancelled: kind === 'cancelled',
        }
        const wrapped = Object.assign(new Error(`Command failed (${kind}): ${e.message}\n${e.stdout ?? ''}${e.stderr ?? ''}`), { __deapthToolError: meta })
        throw wrapped
      }
    },
  }
}
