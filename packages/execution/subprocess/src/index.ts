/**
 * @deapth/execution-subprocess — the subprocess capability seam (`ctx.subprocess`).
 *
 * Engineering shape adapted from similar implementations' `packages/subprocess`: a Service definition (seam) + registerable providers;
 * semantics/fallback adapted from Hermes `terminal_backends/process_registry*.py`:
 *   - process group (POSIX detached → pgid=pid), termination SIGTERM → grace → SIGKILL the whole group;
 *   - bounded output tail + optional full spill file (spill over the cap is reclaimed, incomplete files deleted);
 *   - idempotent, bounded dispose, exit wait never hangs;
 *   - provider failures fail loudly, never silently degrade.
 *
 * Phase A ships a built-in LocalSubprocessProvider (node:child_process); later ACP/LSP/MCP/remote sandboxes can register as providers.
 */
import { Service } from '@deapth/cordis'
import type { Context } from '@deapth/cordis'
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, rmSync, writeSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { killTree, platform } from '@deapth/platform'

declare module '@deapth/cordis' {
  interface Context {
    subprocess: SubprocessService
  }
}

export type SubprocessOutputMode = 'pipe' | 'inherit' | 'ignore'
export type SubprocessStdinMode = 'ignore' | 'pipe' | { data: string }

export interface SubprocessCollectSpec {
  /** In-memory tail byte cap (UTF-8). */
  maxBytes: number
  /** Persist full output to disk (spill file); delete the incomplete file when output exceeds spill.maxBytes. */
  spill?: { maxBytes?: number; dir?: string; name?: string }
}

export interface SubprocessSpawnRequest {
  command: string
  args?: string[]
  cwd?: string
  /** Explicit variables merged into the inherited env; undefined means delete that variable. */
  env?: Record<string, string | undefined>
  /** Env inheritance mode: inherit (default) / scrub (strip credential-shaped ambient env then merge explicit env) / empty (empty env + explicit env). */
  envMode?: 'inherit' | 'scrub' | 'empty'
  /** Request a PTY; fail-loud when the provider doesn't support it (SUBPROCESS_PTY_UNSUPPORTED). */
  pty?: boolean
  /** Intentionally unmanaged daemon (e.g. a browser): still spawned via this seam, but not counted in activeHandles and not killed on service dispose. */
  detachedDaemon?: boolean
  /** true=platform default shell; string=specified shell path; false=direct argv (default). */
  shell?: boolean | string
  stdin?: SubprocessStdinMode
  stdout?: SubprocessOutputMode
  stderr?: SubprocessOutputMode
  /** Bounded stdout/stderr collection (tail + optional spill). */
  capture?: SubprocessCollectSpec
  /** POSIX uses an independent process group (default true; ignored on Windows, which uses taskkill /T). */
  detached?: boolean
  windowsHide?: boolean
  /** Timeout (ms): auto-terminate and mark timeout when it elapses. */
  timeoutMs?: number
  /** Cancel: terminate on abort. */
  signal?: AbortSignal
  /** Ownership metadata (session/profile/workspace etc., for upper-layer registration/audit). */
  meta?: Record<string, unknown>
  /** Specify a provider (defaults to the active provider). */
  provider?: string
}

export interface SubprocessExit {
  code: number | null
  signal: NodeJS.Signals | null
  error?: string
  timedOut?: boolean
}

export interface CollectedOutput {
  text: string
  truncated: boolean
  spillPath?: string
  bytesTotal: number
}

export type SubprocessEvent =
  | { type: 'stdout'; chunk: Buffer }
  | { type: 'stderr'; chunk: Buffer }
  | { type: 'exit'; exit: SubprocessExit }
  | { type: 'error'; error: Error }

export interface SubprocessHandle {
  readonly id: string
  readonly pid?: number
  readonly pgid?: number
  readonly startedAt: number
  readonly exited: boolean
  readonly exit: SubprocessExit | null
  readonly stdin: NodeJS.WritableStream | null
  readonly stdout: NodeJS.ReadableStream | null
  readonly stderr: NodeJS.ReadableStream | null
  onEvent(listener: (ev: SubprocessEvent) => void): () => void
  wait(): Promise<SubprocessExit>
  kill(signal?: NodeJS.Signals): boolean
  terminate(opts?: { graceMs?: number }): Promise<SubprocessExit>
  dispose(): Promise<void>
  collected(stream: 'stdout' | 'stderr'): CollectedOutput
}

export interface SubprocessProvider {
  readonly id: string
  readonly name?: string
  available?(): boolean
  spawn(req: SubprocessSpawnRequest): SubprocessHandle
  resolveExecutable?(command: string, env?: Record<string, string | undefined>): string | null
  /** Whether PTY is supported (default false). */
  readonly supportsPty?: boolean
}

export interface SubprocessServiceConfig {
  provider?: SubprocessProvider
  providerId?: string
  /** Default dir for capture.spill.dir (usually <home>/cache/process-output). */
  spillDir?: string
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function newId(): string {
  return `proc_${randomBytes(6).toString('hex')}`
}

/** Bounded tail collector + optional full spill file. */
class TailCollector {
  private chunks: Buffer[] = []
  private bytes = 0
  private totalBytes = 0
  private spillFd: number | null = null
  private spillPath: string | undefined
  private spillBytes = 0
  private spillLimit = 0
  private spillClosed = false
  private spillFailed = false

  constructor(private readonly maxBytes: number, spill?: SubprocessCollectSpec['spill']) {
    if (!spill) return
    try {
      const dir = spill.dir ?? ''
      if (!dir) return
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const name = spill.name ?? `${Date.now().toString(36)}.log`
      const path = join(dir, name)
      this.spillFd = openSync(path, 'w', 0o600)
      this.spillPath = path
      this.spillLimit = spill.maxBytes && spill.maxBytes > 0 ? spill.maxBytes : 50 * 1024 * 1024
    } catch {
      this.spillFailed = true
      this.spillPath = undefined
      this.spillFd = null
    }
  }

  push(chunk: Buffer): void {
    if (!chunk.length) return
    this.totalBytes += chunk.length
    this.chunks.push(chunk)
    this.bytes += chunk.length
    while (this.bytes > this.maxBytes && this.chunks.length) {
      const first = this.chunks[0]!
      const over = this.bytes - this.maxBytes
      if (first.length <= over) {
        this.chunks.shift()
        this.bytes -= first.length
      } else {
        this.chunks[0] = first.subarray(over)
        this.bytes -= over
      }
    }
    if (this.spillFd !== null && !this.spillClosed) {
      try {
        if (this.spillBytes + chunk.length > this.spillLimit) {
          // past the full-output cap: discard the incomplete spill file (reference-implementation semantics, no partial files kept)
          try { closeSync(this.spillFd) } catch { /* ignore */ }
          this.spillFd = null
          this.spillClosed = true
          if (this.spillPath) { try { rmSync(this.spillPath, { force: true }) } catch { /* ignore */ } }
          this.spillPath = undefined
        } else {
          writeSync(this.spillFd, chunk)
          this.spillBytes += chunk.length
        }
      } catch {
        this.spillFailed = true
        try { if (this.spillFd !== null) closeSync(this.spillFd) } catch { /* ignore */ }
        this.spillFd = null
        this.spillClosed = true
        if (this.spillPath) { try { rmSync(this.spillPath, { force: true }) } catch { /* ignore */ } }
        this.spillPath = undefined
      }
    }
  }

  finish(): void {
    if (this.spillFd !== null) {
      try { closeSync(this.spillFd) } catch { /* ignore */ }
      this.spillFd = null
    }
    this.spillClosed = true
    if (this.totalBytes === 0 && this.spillPath) {
      try { rmSync(this.spillPath, { force: true }) } catch { /* ignore */ }
      this.spillPath = undefined
    }
  }

  result(): CollectedOutput {
    const text = Buffer.concat(this.chunks).toString('utf8')
    return {
      text,
      truncated: this.totalBytes > this.bytes,
      bytesTotal: this.totalBytes,
      ...(this.spillPath ? { spillPath: this.spillPath } : {}),
    }
  }
}

class LocalSubprocessHandle implements SubprocessHandle {
  readonly id: string
  readonly startedAt = Date.now()
  readonly stdin: NodeJS.WritableStream | null
  readonly stdout: NodeJS.ReadableStream | null
  readonly stderr: NodeJS.ReadableStream | null
  private readonly collectors: { stdout?: TailCollector; stderr?: TailCollector }
  private readonly listeners = new Set<(ev: SubprocessEvent) => void>()
  private exitState: SubprocessExit | null = null
  private readonly exitPromise: Promise<SubprocessExit>
  private resolveExit!: (exit: SubprocessExit) => void
  private timer: ReturnType<typeof setTimeout> | undefined
  private abortHandler: (() => void) | undefined
  private disposed = false

  constructor(
    private readonly child: ReturnType<typeof spawn>,
    private readonly req: SubprocessSpawnRequest,
  ) {
    this.id = String((req.meta?.id as string | undefined) ?? newId())
    this.pid = child.pid
    this.pgid = req.detached !== false && process.platform !== 'win32' && child.pid ? child.pid : undefined
    this.stdin = (child.stdin as NodeJS.WritableStream | null) ?? null
    this.stdout = (child.stdout as NodeJS.ReadableStream | null) ?? null
    this.stderr = (child.stderr as NodeJS.ReadableStream | null) ?? null
    this.exitPromise = new Promise((resolvePromise) => { this.resolveExit = resolvePromise })

    const capture = req.capture
    this.collectors = {
      ...(capture && child.stdout ? { stdout: new TailCollector(capture.maxBytes, capture.spill ? { ...capture.spill, name: capture.spill.name ?? `${this.id}-stdout.log` } : undefined) } : {}),
      ...(capture && child.stderr ? { stderr: new TailCollector(capture.maxBytes, capture.spill ? { ...capture.spill, name: capture.spill.name ? `${capture.spill.name}.stderr` : `${this.id}-stderr.log` } : undefined) } : {}),
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      this.collectors.stdout?.push(chunk)
      this.emit({ type: 'stdout', chunk })
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      this.collectors.stderr?.push(chunk)
      this.emit({ type: 'stderr', chunk })
    })
    child.once('error', (error: Error) => {
      this.emit({ type: 'error', error })
      this.finish({ code: null, signal: null, error: error.message })
    })
    child.once('close', (code, signal) => {
      this.finish({ code: code ?? null, signal: (signal as NodeJS.Signals | null) ?? null })
    })

    if (req.timeoutMs && req.timeoutMs > 0) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        void this.terminate({ graceMs: 1500 }).then(() => {
          if (this.exitState && this.exitState.code === null && this.exitState.signal) {
            this.exitState = { ...this.exitState, timedOut: true }
          }
        })
      }, req.timeoutMs)
      this.timer.unref?.()
    }
    if (req.signal) {
      this.abortHandler = () => { void this.terminate() }
      if (req.signal.aborted) queueMicrotask(this.abortHandler)
      else req.signal.addEventListener('abort', this.abortHandler, { once: true })
    }

    if (req.stdin && typeof req.stdin === 'object' && 'data' in req.stdin && child.stdin) {
      try { child.stdin.end(String(req.stdin.data)) } catch { /* ignore */ }
    }
  }

  readonly pid?: number
  readonly pgid?: number

  get exited(): boolean { return this.exitState !== null }
  get exit(): SubprocessExit | null { return this.exitState }

  private emit(ev: SubprocessEvent): void {
    for (const listener of [...this.listeners]) {
      try { listener(ev) } catch { /* listener failure never breaks lifecycle */ }
    }
  }

  private finish(exit: SubprocessExit): void {
    if (this.exitState) return
    this.exitState = exit
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    if (this.abortHandler && this.req.signal) {
      try { this.req.signal.removeEventListener('abort', this.abortHandler) } catch { /* ignore */ }
      this.abortHandler = undefined
    }
    this.collectors.stdout?.finish()
    this.collectors.stderr?.finish()
    this.emit({ type: 'exit', exit })
    this.resolveExit(exit)
  }

  onEvent(listener: (ev: SubprocessEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  wait(): Promise<SubprocessExit> {
    return this.exitPromise
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.exited) return false
    try {
      if (process.platform === 'win32') {
        if (signal === 'SIGKILL' || signal === 'SIGTERM' || signal === 'SIGINT') {
          if (this.pid) killTree(this.pid)
          else this.child.kill()
        } else this.child.kill(signal)
        return true
      }
      if (this.pgid) {
        try { process.kill(-this.pgid, signal); return true } catch { /* fallback below */ }
      }
      return this.child.kill(signal)
    } catch {
      return false
    }
  }

  async terminate(opts: { graceMs?: number } = {}): Promise<SubprocessExit> {
    if (this.exitState) return this.exitState
    const graceMs = Math.max(0, opts.graceMs ?? 2000)
    this.kill(platform.sigTerm ?? 'SIGTERM')
    if (graceMs > 0) {
      const settled = await Promise.race([this.exitPromise, sleep(graceMs).then(() => null)])
      if (settled) return settled
    }
    if (!this.exited) this.kill(platform.sigKill ?? 'SIGKILL')
    if (!this.exited && process.platform === 'win32' && this.pid) {
      try { killTree(this.pid) } catch { /* ignore */ }
    }
    const final = await Promise.race([this.exitPromise, sleep(1500).then(() => null)])
    if (final) return final
    // extreme fallback: even if the underlying handle never reports close, the caller must not hang.
    if (!this.exitState) {
      this.finish({ code: null, signal: 'SIGKILL', error: 'process did not report exit after kill' })
    }
    return this.exitState!
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    try { await this.terminate({ graceMs: 1500 }) } catch { /* ignore */ }
    this.listeners.clear()
  }

  collected(stream: 'stdout' | 'stderr'): CollectedOutput {
    return this.collectors[stream]?.result() ?? { text: '', truncated: false, bytesTotal: 0 }
  }
}

export class LocalSubprocessProvider implements SubprocessProvider {
  readonly id = 'local'
  readonly name = 'Local subprocess (node:child_process)'

  constructor(private readonly opts: { spillDir?: string } = {}) {}

  available(): boolean { return true }

  resolveExecutable(command: string, env?: Record<string, string | undefined>): string | null {
    if (!command) return null
    if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
      const p = resolve(command)
      return existsSync(p) ? p : null
    }
    const pathEnv = (env?.PATH ?? process.env.PATH ?? '').trim()
    const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']
    for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
      for (const ext of exts) {
        const p = join(dir, command + ext)
        if (existsSync(p)) return p
      }
    }
    return null
  }

  get supportsPty(): boolean { return process.platform !== 'win32' }

  spawn(req: SubprocessSpawnRequest): SubprocessHandle {
    if (req.pty === true && !this.supportsPty) throw new Error('SUBPROCESS_PTY_UNSUPPORTED: active subprocess provider does not support PTY')
    const env: Record<string, string> = {}
    if (req.envMode !== 'empty') {
      const secretRe = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|PRIVATE|SESSION)/i
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v !== 'string') continue
        if (req.envMode === 'scrub' && secretRe.test(k)) continue
        env[k] = v
      }
    }
    for (const [k, v] of Object.entries(req.env ?? {})) {
      if (v === undefined) delete env[k]
      else env[k] = String(v)
    }
    const stdout = req.stdout ?? 'pipe'
    const stderr = req.stderr ?? 'pipe'
    const stdinMode = req.stdin ?? 'ignore'
    const stdio: Array<'ignore' | 'pipe' | 'inherit'> = [
      stdinMode === 'ignore' ? 'ignore' : 'pipe',
      stdout === 'inherit' ? 'inherit' : stdout === 'ignore' ? 'ignore' : 'pipe',
      stderr === 'inherit' ? 'inherit' : stderr === 'ignore' ? 'ignore' : 'pipe',
    ]
    let shellOpt = req.shell === true ? platform.shell : typeof req.shell === 'string' && req.shell ? req.shell : false
    let spawnCommand = req.command
    let spawnArgs = req.args ?? []
    if (req.pty === true) {
      // POSIX PTY: allocate a pseudo-terminal via the system script tool (macOS and Linux flag syntax differs); Windows is already rejected via supportsPty.
      const quote = (s: string) => `'${String(s).replace(/'/g, `'\\''`)}'`
      if (process.platform === 'darwin') {
        if (shellOpt) { spawnArgs = ['-q', '/dev/null', String(shellOpt), '-c', req.command]; shellOpt = false; spawnCommand = '/usr/bin/script' }
        else { spawnArgs = ['-q', '/dev/null', spawnCommand, ...spawnArgs]; spawnCommand = '/usr/bin/script' }
      } else {
        const cmdStr = shellOpt ? `${quote(String(shellOpt))} -c ${quote(req.command)}` : [spawnCommand, ...spawnArgs].map(quote).join(' ')
        spawnCommand = '/usr/bin/script'
        spawnArgs = ['-q', '-c', cmdStr, '/dev/null']
        shellOpt = false
      }
    }
    const detached = req.detached ?? process.platform !== 'win32'
    const capture = req.capture
      ? {
          maxBytes: Math.max(1024, req.capture.maxBytes),
          ...(req.capture.spill
            ? {
                spill: {
                  maxBytes: req.capture.spill.maxBytes,
                  dir: req.capture.spill.dir ?? this.opts.spillDir,
                  ...(req.capture.spill.name ? { name: req.capture.spill.name } : {}),
                },
              }
            : {}),
        }
      : undefined
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(spawnCommand, spawnArgs, {
        cwd: req.cwd,
        env,
        shell: shellOpt,
        stdio,
        detached,
        windowsHide: req.windowsHide ?? true,
      })
    } catch (e) {
      throw new Error(`SUBPROCESS_SPAWN_FAILED: ${(e as Error)?.message ?? e}`)
    }
    return new LocalSubprocessHandle(child, { ...req, capture, detached })
  }
}

let activeSubprocessService: SubprocessService | undefined
export function activeSubprocess(): SubprocessService | undefined { return activeSubprocessService }

export class SubprocessService extends Service {
  static inject = [] as const
  private readonly providers = new Map<string, SubprocessProvider>()
  private activeId: string | null = null
  private readonly activeHandles = new Set<SubprocessHandle>()

  constructor(ctx: Context, config: SubprocessServiceConfig = {}) {
    super(ctx, 'subprocess')
    activeSubprocessService = this
    this.registerProvider(config.provider ?? new LocalSubprocessProvider({ spillDir: config.spillDir }))
    if (config.providerId) this.setActiveProvider(config.providerId)
    ctx.effect(() => () => {
      if (activeSubprocessService === this) activeSubprocessService = undefined
      // service dispose (gateway exit): terminate all still-live subprocesses (doesn't block dispose's sync return).
      void this.disposeAll()
    })
  }

  registerProvider(provider: SubprocessProvider): () => void {
    const id = String(provider?.id ?? '').trim()
    if (!id) throw new Error('subprocess provider requires an id')
    if (typeof provider.spawn !== 'function') throw new Error(`subprocess provider '${id}' requires spawn()`)
    const existed = this.providers.get(id)
    this.providers.set(id, provider)
    if (!this.activeId) this.activeId = id
    return () => {
      if (this.providers.get(id) === provider) {
        this.providers.delete(id)
        if (this.activeId === id) this.activeId = this.providers.keys().next().value ?? null
      }
    }
  }

  listProviders(): string[] { return [...this.providers.keys()] }
  activeProviderId(): string | null { return this.activeId }
  setActiveProvider(id: string): void {
    if (!this.providers.has(id)) throw new Error(`SUBPROCESS_PROVIDER_NOT_FOUND: unknown provider '${id}'`)
    this.activeId = id
  }

  provider(id?: string): SubprocessProvider {
    const wanted = id ?? this.activeId
    const p = wanted ? this.providers.get(wanted) : undefined
    if (!p) throw new Error(`SUBPROCESS_PROVIDER_NOT_FOUND: ${wanted ? `unknown provider '${wanted}'` : 'no subprocess provider registered'}`)
    if (p.available && !p.available()) throw new Error(`SUBPROCESS_PROVIDER_UNAVAILABLE: provider '${p.id}' is unavailable`)
    return p
  }

  spawn(req: SubprocessSpawnRequest): SubprocessHandle {
    const provider = this.provider(req.provider)
    if (req.pty === true && provider.supportsPty !== true) {
      throw new Error(`SUBPROCESS_PTY_UNSUPPORTED: subprocess provider '${provider.id}' does not support PTY`)
    }
    const handle = provider.spawn(req)
    if (req.detachedDaemon !== true) {
      this.activeHandles.add(handle)
      void handle.wait().then(() => this.activeHandles.delete(handle)).catch(() => { this.activeHandles.delete(handle) })
    }
    return handle
  }

  resolveExecutable(command: string, env?: Record<string, string | undefined>, providerId?: string): string | null {
    const p = this.provider(providerId)
    return p.resolveExecutable ? p.resolveExecutable(command, env) : null
  }

  activeCount(): number { return this.activeHandles.size }

  async disposeAll(): Promise<void> {
    const handles = [...this.activeHandles]
    await Promise.allSettled(handles.map((h) => h.dispose()))
    this.activeHandles.clear()
  }
}

export default SubprocessService
