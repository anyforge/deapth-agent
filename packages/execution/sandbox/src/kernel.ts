/**
 * execute_code persistent session kernel (Phase 1.5b, strict REPL semantics).
 *
 * Each session (key = sessionId + mode + cwd + script_tools + sandboxPrefix) reuses one resident Node subprocess;
 * inside it a Node REPL runs (useGlobal:false), so top-level const/let/var, globalThis, dynamic import, and top-level await
 * persist across cells; duplicate declarations / static imports error per REPL syntax (but never hang — returned as a cell error).
 * The parent does TS type stripping before sending a cell; the child receives cells over a loopback TCP control plane and returns stdout/stderr/error.
 * The PTC tool bridge keeps one loopback TCP connection per kernel; each cell rebinds authorization (dispatch/budget/cancel/allowlist),
 * so delayed calls from an old cell are rejected by cellId mismatch.
 * A single-cell timeout/cancel kills the kernel outright (state lost); reset explicitly rebuilds; idle timeout / max kernel count auto-reclaims.
 */
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as nodeModule from 'node:module'
import { platform } from '@deapth/platform'
import type { SubprocessHandle, SubprocessService } from '@deapth/execution-subprocess'
import {
  runCode, spillFullOutput, PTC_BRIDGE_PRELOAD, DEFAULT_TIMEOUT, DEFAULT_MAX_TOOL_CALLS,
  MAX_STDOUT_BYTES, MAX_BUFFER_BYTES,
  type SandboxOptions, type SandboxToolBridge, type SandboxResult,
} from './index'

export const DEFAULT_KERNEL_IDLE_TIMEOUT = 1800
export const DEFAULT_MAX_SESSION_KERNELS = 4
const KERNEL_READY_TIMEOUT_MS = 10_000

export interface KernelExecuteOptions extends Omit<SandboxOptions, 'subprocess'> {
  /** TS/JS code to run this time (the parent type-strips it before feeding the kernel). */
  code: string
  /** Must be provided by ctx.subprocess (the resident subprocess starts via the seam). */
  subprocess: SubprocessService
  /** Session id; without it the persistent kernel is disabled (falls back to a one-shot subprocess). */
  sessionId?: string
  /** Discard the current kernel (if any) and run this code in a fresh kernel. */
  reset?: boolean
  /** Default true; false matches the old behavior (a fresh subprocess each time). */
  persistent?: boolean
  /** Idle-reclaim seconds (default 1800). */
  idleTimeoutSec?: number
  /** Max resident kernels (default 4, idle kernels reclaimed LRU). */
  maxKernels?: number
}

export interface KernelExecuteResult extends SandboxResult {
  kernel_reused?: boolean
  kernel_reset?: boolean
  kernel_id?: string
  kernel_fallback?: boolean
  kernel_error?: string
  kernel_state_lost?: boolean
}

interface CellState {
  id: string
  dispatch: ((name: string, args: unknown, signal?: AbortSignal) => Promise<unknown>) | null
  parallelTools: Set<string>
  maxToolCalls: number
  maxParallelCalls: number
  toolCalls: number
  maxParallelObserved: number
  activeParallel: number
  exclusiveRunning: boolean
  tasks: Array<{ parallel: boolean; start: () => void }>
  abort: AbortController
  closed: boolean
}

interface KernelEntry {
  id: string
  key: string
  dir: string
  handle: SubprocessHandle
  controlServer: Server
  controlSocket?: Socket
  controlToken: string
  toolServer?: Server
  toolSockets: Set<Socket>
  tools: string[]
  cell: CellState | null
  pending?: {
    id: string
    settle: (msg: KernelResultMessage) => void
  }
  busy: boolean
  alive: boolean
  idleTimer?: ReturnType<typeof setTimeout>
  ready: Promise<void>
  stderrRing: string
}

interface KernelResultMessage {
  type: 'result'
  id: string
  ok: boolean
  stdout?: string
  stderr?: string
  error?: string
}

const KERNEL_DRIVER = `import net from 'node:net'
import repl from 'node:repl'
import { PassThrough } from 'node:stream'

const host = process.env.DEAPTH_KERNEL_HOST || '127.0.0.1'
const port = Number(process.env.DEAPTH_KERNEL_PORT || 0)
const token = process.env.DEAPTH_KERNEL_TOKEN || ''
const output = new PassThrough()
const input = new PassThrough()
const replServer = repl.start({ prompt: '', input, output, terminal: false, useGlobal: false })
try {
  replServer.context.tools = globalThis.tools
  replServer.context.ToolCallError = globalThis.ToolCallError
} catch { /* context injection best-effort */ }
let active = null
const origOut = process.stdout.write.bind(process.stdout)
const origErr = process.stderr.write.bind(process.stderr)
function append(stream, chunk) {
  if (!active) return
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
  const text = buf.toString('utf8')
  const prev = active[stream] || ''
  if (prev.length < active.maxBytes) active[stream] = prev + text.slice(0, active.maxBytes - prev.length)
  active.bytes[stream] = (active.bytes[stream] || 0) + buf.length
}
function makeWrite(stream, orig) {
  return function (chunk, enc, cb) {
    if (active) {
      append(stream, chunk)
      const callback = typeof enc === 'function' ? enc : cb
      if (typeof callback === 'function') callback()
      return true
    }
    return orig(chunk, enc, cb)
  }
}
process.stdout.write = makeWrite('stdout', origOut)
process.stderr.write = makeWrite('stderr', origErr)
function send(msg) {
  try { socket.write(JSON.stringify(msg) + '\\n') } catch { /* socket closed */ }
}
function finishActive(ok, error) {
  if (!active || active.done) return
  const cell = active
  cell.done = true
  active = null
  if (typeof globalThis.__deapthPtcSetCell === 'function') globalThis.__deapthPtcSetCell(null)
  const msg = { type: 'result', id: cell.id, ok, stdout: cell.stdout, stderr: cell.stderr }
  if (!ok) msg.error = String(error || 'cell failed')
  send(msg)
}
output.on('data', (chunk) => {
  if (!active) return
  const text = chunk.toString('utf8')
  if (replServer.lastError && replServer.lastError !== active.lastError) {
    active.lastError = replServer.lastError
    active.stderr += text
    finishActive(false, active.lastError && active.lastError.message != null ? active.lastError.message : String(active.lastError))
    return
  }
  append('stdout', Buffer.from(text, 'utf8'))
})
const socket = net.connect(port, host)
let buffer = ''
socket.on('connect', () => send({ type: 'ready', token }))
socket.on('error', () => process.exit(0))
socket.on('close', () => process.exit(0))
socket.on('data', (chunk) => {
  buffer += chunk.toString('utf8')
  let idx
  while ((idx = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, idx)
    buffer = buffer.slice(idx + 1)
    if (!line.trim()) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.type === 'close') { try { socket.destroy() } catch { /* ignore */ } process.exit(0) }
    if (msg.type !== 'cell') continue
    if (active) { send({ type: 'result', id: msg.id, ok: false, error: 'kernel busy', stdout: '', stderr: '' }); continue }
    const cell = {
      id: msg.id, stdout: '', stderr: '',
      bytes: { stdout: 0, stderr: 0 },
      maxBytes: Number(msg.maxOutputBytes) > 0 ? Number(msg.maxOutputBytes) : 8 * 1024 * 1024,
      done: false, lastError: null,
    }
    active = cell
    if (typeof globalThis.__deapthPtcSetCell === 'function') globalThis.__deapthPtcSetCell(msg.id)
    replServer.lastError = null
    try {
      replServer.eval(msg.code, replServer.context, 'cell', (err, value) => {
        if (cell.done) return
        if (err) { finishActive(false, err && err.message != null ? err.message : String(err)); return }
        setImmediate(() => { if (!cell.done) finishActive(true, null) })
      })
    } catch (err) {
      finishActive(false, err && err.message != null ? err.message : String(err))
    }
  }
})
process.on('exit', () => { try { socket.destroy() } catch { /* ignore */ } })
`

function stripTs(code: string): string {
  const fn = (nodeModule as unknown as { stripTypeScriptTypes?: (code: string, opts?: { mode?: string }) => string }).stripTypeScriptTypes
  if (typeof fn !== 'function') return code
  return fn(code, { mode: 'strip' })
}

/** Top-level static import (unsupported by the strict REPL): fall back to a one-shot subprocess when detected, for legacy-script compat. */
function hasStaticImport(code: string): boolean {
  return /^\s*import\s+(?!\()(?:[\s\S]*?from\s*)?["'][^"']+["']/m.test(code)
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function roundDuration(started: number): number {
  return Math.round((Date.now() - started) / 10) / 100
}

function headTailBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return { text, truncated: false }
  const head = Math.floor(maxBytes * 0.4)
  const tail = maxBytes - head
  const notice = `\n… [输出截断：共 ${buf.length} 字节，省略中间 ${buf.length - maxBytes} 字节] …\n`
  return { text: buf.subarray(0, head).toString('utf8') + notice + buf.subarray(buf.length - tail).toString('utf8'), truncated: true }
}

function makeCell(id: string, bridge: SandboxToolBridge | undefined): CellState {
  const maxParallelCalls = bridge?.maxParallelCalls && bridge.maxParallelCalls > 0 ? Math.trunc(bridge.maxParallelCalls) : 4
  return {
    id,
    dispatch: bridge?.dispatch ?? null,
    parallelTools: new Set((bridge?.parallelTools ?? []).filter((n) => typeof n === 'string')),
    maxToolCalls: bridge?.maxToolCalls && bridge.maxToolCalls > 0 ? Math.trunc(bridge.maxToolCalls) : DEFAULT_MAX_TOOL_CALLS,
    maxParallelCalls,
    toolCalls: 0,
    maxParallelObserved: 0,
    activeParallel: 0,
    exclusiveRunning: false,
    tasks: [],
    abort: new AbortController(),
    closed: false,
  }
}

function closeCell(cell: CellState): void {
  cell.closed = true
  cell.tasks.length = 0
  try { cell.abort.abort() } catch { /* ignore */ }
  cell.dispatch = null
}

function pumpCell(entry: KernelEntry): void {
  const cell = entry.cell
  if (!cell || cell.closed) return
  while (cell.tasks.length > 0) {
    const head = cell.tasks[0]!
    if (!head.parallel) {
      if (cell.exclusiveRunning || cell.activeParallel > 0) break
      cell.tasks.shift()
      cell.exclusiveRunning = true
      head.start()
    } else {
      if (cell.exclusiveRunning || cell.activeParallel >= cell.maxParallelCalls) break
      cell.tasks.shift()
      cell.activeParallel += 1
      if (cell.activeParallel > cell.maxParallelObserved) cell.maxParallelObserved = cell.activeParallel
      head.start()
    }
  }
}

function releaseCellTask(entry: KernelEntry, cell: CellState, parallel: boolean): void {
  if (parallel) cell.activeParallel = Math.max(0, cell.activeParallel - 1)
  else cell.exclusiveRunning = false
  if (!cell.closed) pumpCell(entry)
}

export class KernelManager {
  private readonly kernels = new Map<string, KernelEntry>()
  /** Mutually-exclusive creation per key: concurrent executes share one createKernel, avoiding duplicate kernel processes. */
  private readonly inflight = new Map<string, Promise<KernelEntry>>()
  private readonly idleTimeoutSec: number
  private readonly maxKernels: number
  private seq = 0
  private readonly exitHandler = () => {
    // synchronously kill resident kernels on parent exit, avoiding leftover child processes / process groups
    for (const entry of this.kernels.values()) {
      try { entry.handle?.kill('SIGKILL') } catch { /* ignore */ }
    }
  }

  constructor(opts: { idleTimeoutSec?: number; maxKernels?: number } = {}) {
    this.idleTimeoutSec = opts.idleTimeoutSec && opts.idleTimeoutSec > 0 ? opts.idleTimeoutSec : DEFAULT_KERNEL_IDLE_TIMEOUT
    this.maxKernels = opts.maxKernels && opts.maxKernels > 0 ? Math.trunc(opts.maxKernels) : DEFAULT_MAX_SESSION_KERNELS
    process.on('exit', this.exitHandler)
  }

  async execute(opts: KernelExecuteOptions): Promise<KernelExecuteResult> {
    const started = Date.now()
    const mode = opts.mode === 'strict' ? 'strict' : 'project'
    const cwd = opts.cwd ? resolve(opts.cwd) : process.cwd()
    const timeout = opts.timeout && opts.timeout > 0 ? opts.timeout : DEFAULT_TIMEOUT
    const maxStdoutBytes = opts.maxStdoutBytes && opts.maxStdoutBytes > 0 ? opts.maxStdoutBytes : MAX_STDOUT_BYTES
    const maxBufferBytes = opts.maxBufferBytes && opts.maxBufferBytes > 0 ? opts.maxBufferBytes : MAX_BUFFER_BYTES
    const bridge = opts.toolBridge
    const tools = [...new Set((bridge?.tools ?? []).filter((n) => typeof n === 'string' && n.length > 0 && n.length <= 128))]
    const persistent = opts.persistent !== false && Boolean(opts.sessionId)
    const oneShotOptions: SandboxOptions = {
      mode, cwd, timeout, maxStdoutBytes, maxBufferBytes,
      ...(opts.spillDir ? { spillDir: opts.spillDir } : {}),
      ...(opts.spillMaxBytes ? { spillMaxBytes: opts.spillMaxBytes } : {}),
      ...(opts.sandboxPrefix ? { sandboxPrefix: opts.sandboxPrefix } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      subprocess: opts.subprocess,
      ...(bridge ? { toolBridge: bridge } : {}),
    }
    if (!persistent) {
      const r = await runCode(opts.code, oneShotOptions)
      return { ...r, kernel_reused: false, kernel_reset: false }
    }
    if (opts.signal?.aborted) {
      return { status: 'error', output: '', error: 'execute_code cancelled', exit_code: -1, duration_seconds: roundDuration(started), kernel_reused: false, kernel_reset: opts.reset === true, cancelled: true }
    }
    const key = JSON.stringify({
      sessionId: opts.sessionId,
      mode,
      cwd,
      tools: [...tools].sort(),
      sandboxPrefix: opts.sandboxPrefix ? `${opts.sandboxPrefix.command}\u0000${opts.sandboxPrefix.args.join('\u0000')}` : null,
    })
    let entry = this.kernels.get(key)
    let reused = false
    if (entry && !entry.alive) {
      if (this.kernels.get(key) === entry) this.kernels.delete(key)
      entry = undefined
    }
    if (opts.reset) {
      // reset must first clear the old kernel (including entries being created / already invalid), then decide whether to take the static-import one-shot fallback.
      if (entry) await this.killEntry(entry)
      const pendingCreate = this.inflight.get(key)
      if (pendingCreate) { try { const created = await pendingCreate; await this.killEntry(created) } catch { /* ignore */ } }
      entry = undefined
    }
    if (hasStaticImport(opts.code)) {
      // legacy-script compat: the strict REPL kernel doesn't support static import; such code runs one-shot (reset already handled above).
      const r = await runCode(opts.code, oneShotOptions)
      return {
        ...r, kernel_reused: false, kernel_reset: opts.reset === true,
        kernel_fallback: true,
        kernel_error: 'top-level static import statement: ran in one-shot mode (strict REPL kernel supports dynamic import() only; no state persists)',
      }
    }
    if (!entry) {
      try {
        let creating = this.inflight.get(key)
        if (!creating) {
          creating = this.createKernel(key, opts, { mode, cwd, timeout, maxStdoutBytes, maxBufferBytes, tools })
            .then((created) => {
              const existing = this.kernels.get(key)
              if (existing && existing !== created && existing.alive) {
                void this.killEntry(created)
                return existing
              }
              this.kernels.set(key, created)
              this.evictIfNeeded(created)
              return created
            })
            .finally(() => { if (this.inflight.get(key) === creating) this.inflight.delete(key) })
          this.inflight.set(key, creating)
        }
        entry = await creating
      } catch (err) {
        const r = await runCode(opts.code, oneShotOptions)
        return { ...r, kernel_reused: false, kernel_reset: opts.reset === true, kernel_fallback: true, kernel_error: errText(err) }
      }
    } else {
      reused = true
      if (entry.tools.join('\u0000') !== tools.join('\u0000')) {
        await this.killEntry(entry)
        return this.execute(opts)
      }
    }
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined }
    if (entry.busy) {
      return { status: 'error', output: '', error: 'persistent kernel is busy with another cell', exit_code: -1, duration_seconds: roundDuration(started), kernel_reused: reused, kernel_reset: opts.reset === true, kernel_id: entry.id }
    }
    let code: string
    try { code = stripTs(opts.code) } catch (err) {
      this.scheduleIdle(entry)
      return { status: 'error', output: '', error: `TypeScript strip failed: ${errText(err)}`, exit_code: -1, duration_seconds: roundDuration(started), kernel_reused: reused, kernel_reset: opts.reset === true, kernel_id: entry.id }
    }
    const cell = makeCell(`cell_${++this.seq}`, bridge)
    entry.cell = cell
    entry.busy = true
    const result = await this.runCell(entry, cell, code, timeout, maxStdoutBytes, maxBufferBytes, reused, opts.reset === true, Boolean(bridge), started, opts.spillDir, opts.spillMaxBytes, opts.signal)
    if (entry.alive) {
      entry.busy = false
      entry.cell = null
      closeCell(cell)
      this.scheduleIdle(entry)
    }
    return result
  }

  private async createKernel(
    key: string,
    opts: KernelExecuteOptions,
    cfg: { mode: 'project' | 'strict'; cwd: string; timeout: number; maxStdoutBytes: number; maxBufferBytes: number; tools: string[] },
  ): Promise<KernelEntry> {
    const dir = await mkdtemp(join(tmpdir(), 'deapth-kernel-'))
    const bridgeTools = cfg.tools
    const controlToken = randomBytes(16).toString('hex')
    const toolToken = randomBytes(16).toString('hex')
    let controlServer: Server | undefined
    let toolServer: Server | undefined
    let pendingEntry: KernelEntry | undefined
    const toolSockets = new Set<Socket>()
    try {
      await writeFile(join(dir, 'deapth-ptc-bridge.mjs'), PTC_BRIDGE_PRELOAD, 'utf8')
      await writeFile(join(dir, 'kernel-driver.mjs'), KERNEL_DRIVER, 'utf8')
      let readyResolve!: () => void
      let readyReject!: (e: Error) => void
      const ready = new Promise<void>((res, rej) => { readyResolve = res; readyReject = rej })
      const entry: KernelEntry = {
        id: `k_${randomBytes(4).toString('hex')}`,
        key, dir,
        handle: undefined as unknown as SubprocessHandle,
        controlServer: undefined as unknown as Server,
        controlToken,
        toolSockets,
        tools: bridgeTools,
        cell: null,
        busy: false,
        alive: true,
        ready,
        stderrRing: '',
      }
      // control plane: the child sends ready / result after connecting
      controlServer = createServer((socket) => {
        entry.controlSocket = socket
        let buffer = ''
        socket.on('close', () => { if (entry.controlSocket === socket) entry.controlSocket = undefined })
        socket.on('error', () => { /* exit handled by handle.wait */ })
        socket.on('data', (chunk) => {
          buffer += chunk.toString('utf8')
          if (buffer.length > 4 * 1024 * 1024) { try { socket.destroy() } catch { /* ignore */ } return }
          let idx: number
          while ((idx = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, idx)
            buffer = buffer.slice(idx + 1)
            if (!line.trim()) continue
            let msg: Record<string, unknown>
            try { msg = JSON.parse(line) as Record<string, unknown> } catch { continue }
            if (msg.type === 'ready') {
              if (msg.token !== controlToken) { readyReject(new Error('kernel control token mismatch')); try { socket.destroy() } catch { /* ignore */ } return }
              readyResolve()
              continue
            }
            if (msg.type === 'result' && entry.pending && msg.id === entry.pending.id) {
              const p = entry.pending
              entry.pending = undefined
              p.settle(msg as unknown as KernelResultMessage)
            }
          }
        })
      })
      await new Promise<void>((res, rej) => {
        controlServer!.once('error', rej)
        controlServer!.listen(0, '127.0.0.1', () => { controlServer!.off('error', rej); res() })
      })
      const controlAddr = controlServer.address()
      const controlPort = typeof controlAddr === 'object' && controlAddr ? controlAddr.port : 0
      if (!controlPort) throw new Error('kernel control port allocation failed')
      entry.controlServer = controlServer

      // PTC tool bridge: one loopback server per kernel; authorization bound per cell
      if (bridgeTools.length > 0) {
        toolServer = createServer((socket) => {
          toolSockets.add(socket)
          let buffer = ''
          const send = (msg: Record<string, unknown>) => {
            if (socket.destroyed) return
            try { socket.write(JSON.stringify(msg) + '\n') } catch { /* closed */ }
          }
          socket.on('close', () => toolSockets.delete(socket))
          socket.on('error', () => { /* ignore */ })
          socket.on('data', (chunk) => {
            buffer += chunk.toString('utf8')
            if (buffer.length > 2 * 1024 * 1024) { try { socket.destroy() } catch { /* ignore */ } return }
            let idx: number
            while ((idx = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, idx)
              buffer = buffer.slice(idx + 1)
              if (!line.trim()) continue
              let msg: Record<string, unknown>
              try { msg = JSON.parse(line) as Record<string, unknown> } catch { continue }
              const id = msg.id
              const fail = (error: string) => send({ type: 'result', id: id ?? null, ok: false, error, tool: msg.tool })
              if ((typeof id !== 'string' && typeof id !== 'number') || msg.type !== 'call' || msg.token !== toolToken) {
                fail('invalid kernel tool bridge request'); continue
              }
              const toolName = typeof msg.tool === 'string' ? msg.tool : ''
              if (!bridgeTools.includes(toolName)) { fail(`tool '${toolName}' is not allowed inside execute_code`); continue }
              const cell = entry.cell
              if (!cell || cell.closed || msg.cellId !== cell.id) { fail('tool call does not belong to the active execute_code cell'); continue }
              if (!cell.dispatch) { fail('tool bridge is unavailable'); continue }
              const args = msg.args === undefined ? {} : msg.args
              if (args === null || typeof args !== 'object' || Array.isArray(args)) { fail('tool arguments must be a JSON object'); continue }
              if (cell.toolCalls >= cell.maxToolCalls) { fail(`tool call limit exceeded (${cell.maxToolCalls}); only the first ${cell.maxToolCalls} nested calls are allowed per execute_code run`); continue }
              cell.toolCalls += 1
              const parallel = cell.parallelTools.has(toolName)
              cell.tasks.push({
                parallel,
                start: () => {
                  let run: Promise<unknown>
                  try { run = cell.dispatch!(toolName, args, cell.abort.signal) } catch (error) { run = Promise.reject(error) }
                  void Promise.resolve(run).then(
                    (value) => send({ type: 'result', id, ok: true, value: value === undefined ? null : value, tool: toolName }),
                    (error) => fail(String((error as Error)?.message ?? error)),
                  ).finally(() => releaseCellTask(entry, cell, parallel))
                },
              })
              pumpCell(entry)
            }
          })
        })
        await new Promise<void>((res, rej) => {
          toolServer!.once('error', rej)
          toolServer!.listen(0, '127.0.0.1', () => { toolServer!.off('error', rej); res() })
        })
        const addr = toolServer.address()
        const port = typeof addr === 'object' && addr ? addr.port : 0
        if (!port) throw new Error('kernel tool bridge port allocation failed')
        entry.toolServer = toolServer
        ;(entry as KernelEntry & { toolPort?: number }).toolPort = port
      }

      const nodeExe = platform.nodePath || process.execPath
      const sandboxed = opts.sandboxPrefix
      const spawnCmd = sandboxed ? sandboxed.command : nodeExe
      const nodeArgs = ['--import', pathToFileURL(join(dir, 'deapth-ptc-bridge.mjs')).href, join(dir, 'kernel-driver.mjs')]
      const spawnArgs = sandboxed ? [...sandboxed.args, nodeExe, ...nodeArgs] : nodeArgs
      const env: Record<string, string> = {
        DEAPTH_KERNEL_HOST: '127.0.0.1',
        DEAPTH_KERNEL_PORT: String(controlPort),
        DEAPTH_KERNEL_TOKEN: controlToken,
      }
      if (opts.toolBridge && bridgeTools.length > 0) {
        const port = (entry as KernelEntry & { toolPort?: number }).toolPort
        env.DEAPTH_PTC_HOST = '127.0.0.1'
        env.DEAPTH_PTC_PORT = String(port)
        env.DEAPTH_PTC_TOKEN = toolToken
        env.DEAPTH_PTC_TOOLS = JSON.stringify(bridgeTools)
      }
      const handle = opts.subprocess.spawn({
        command: spawnCmd,
        args: spawnArgs,
        cwd: cfg.mode === 'strict' ? dir : cfg.cwd,
        stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true,
        envMode: 'scrub',
        env,
        meta: { tool: 'execute_code', kernel: true, ...(bridgeTools.length ? { ptc: true } : {}) },
      })
      entry.handle = handle
      pendingEntry = entry
      handle.onEvent((ev) => {
        if (ev.type === 'stderr') {
          entry.stderrRing = (entry.stderrRing + ev.chunk.toString('utf8')).slice(-8192)
        }
      })
      void handle.wait().then((exit) => {
        this.onKernelExit(entry, exit.code ?? -1, exit.error)
      }).catch((err) => {
        this.onKernelExit(entry, -1, errText(err))
      })
      const timer = setTimeout(() => {
        readyReject(new Error(`kernel startup timed out after ${KERNEL_READY_TIMEOUT_MS}ms`))
      }, KERNEL_READY_TIMEOUT_MS)
      timer.unref?.()
      try {
        await ready
      } finally {
        clearTimeout(timer)
      }
      return entry
    } catch (err) {
      // clean up half-initialized connections/processes/temp dirs
      for (const s of toolSockets) { try { s.destroy() } catch { /* ignore */ } }
      toolSockets.clear()
      try { controlServer?.close() } catch { /* ignore */ }
      try { toolServer?.close() } catch { /* ignore */ }
      if (pendingEntry) {
        pendingEntry.alive = false
        try { pendingEntry.controlSocket?.destroy() } catch { /* ignore */ }
        try { await pendingEntry.handle?.terminate({ graceMs: 250 }) } catch { /* ignore */ }
      }
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      throw err
    }
  }

  private runCell(
    entry: KernelEntry,
    cell: CellState,
    code: string,
    timeout: number,
    maxStdoutBytes: number,
    maxBufferBytes: number,
    reused: boolean,
    reset: boolean,
    ptc: boolean,
    started: number,
    spillDir?: string,
    spillMaxBytes?: number,
    signal?: AbortSignal,
  ): Promise<KernelExecuteResult> {
    return new Promise<KernelExecuteResult>((resolveResult) => {
      let settled = false
      const cleanup = () => {
        clearTimeout(timeoutTimer)
        signal?.removeEventListener('abort', onAbort)
      }
      const settle = (r: KernelExecuteResult) => {
        if (settled) return
        settled = true
        cleanup()
        resolveResult(r)
      }
      const cellId = cell.id
      const onAbort = () => {
        if (entry.pending?.id === cellId) entry.pending = undefined
        void this.killEntry(entry).finally(() => {
          settle({
            status: 'error',
            output: '⏹ 已取消（cancelled），已终止执行并重置持久 kernel（状态已丢失）。',
            error: 'execute_code cancelled',
            exit_code: -1,
            duration_seconds: roundDuration(started),
            kernel_reused: reused,
            kernel_reset: reset,
            kernel_id: entry.id,
            kernel_state_lost: true,
            cancelled: true,
            ...(ptc ? { tool_calls_made: cell.toolCalls, max_parallel_tool_calls: cell.maxParallelObserved, ptc: true } : {}),
          })
        })
      }
      const timeoutTimer = setTimeout(() => {
        if (entry.pending?.id === cellId) entry.pending = undefined
        void this.killEntry(entry).finally(() => {
          settle({
            status: 'timeout',
            output: `⏰ 脚本超时（${timeout}s），已强杀并重置持久 kernel（状态已丢失）。`,
            error: `script timed out after ${timeout}s`,
            exit_code: -1,
            duration_seconds: roundDuration(started),
            kernel_reused: reused,
            kernel_reset: reset,
            kernel_id: entry.id,
            kernel_state_lost: true,
            ...(ptc ? { tool_calls_made: cell.toolCalls, max_parallel_tool_calls: cell.maxParallelObserved, ptc: true } : {}),
          })
        })
      }, timeout * 1000)
      entry.pending = {
        id: cellId,
        settle: (msg) => {
          const rawStdout = String(msg.stdout ?? '')
          const rawStderr = String(msg.stderr ?? '')
          const out = headTailBytes(rawStdout, maxStdoutBytes)
          const errOut = headTailBytes(rawStderr, maxStdoutBytes)
          const truncated = out.truncated || errOut.truncated
          const rawCombined = rawStderr ? (rawStdout ? `${rawStdout}\n--- stderr ---\n${rawStderr}` : `--- stderr ---\n${rawStderr}`) : rawStdout
          const totalBytes = Buffer.byteLength(rawStdout, 'utf8') + Buffer.byteLength(rawStderr, 'utf8')
          let output = out.text
          if (errOut.text) output = output ? `${output}\n--- stderr ---\n${errOut.text}` : `--- stderr ---\n${errOut.text}`
          const ok = msg.ok !== false
          void (async () => {
            let spillPath: string | undefined
            let warning: string | undefined
            if (truncated) {
              spillPath = await spillFullOutput(rawCombined, spillDir, spillMaxBytes)
              warning = spillPath
                ? `execute_code output was truncated (head/tail shown); the script did run. FULL output saved to ${spillPath} — page it with read_file(path="${spillPath}", offset=...) instead of re-running.`
                : 'execute_code output was truncated; the script did run, but only the captured head/tail output is included. Re-run only with narrower output if the omitted data is required.'
            }
            settle({
              status: ok ? 'success' : 'error',
              output,
              ...(ok ? {} : { error: msg.error || 'cell failed' }),
              exit_code: ok ? 0 : 1,
              duration_seconds: roundDuration(started),
              ...(truncated ? {
                stdout_truncated: true, stdout_bytes_total: totalBytes,
                ...(totalBytes > maxStdoutBytes ? { stdout_bytes_omitted: totalBytes - maxStdoutBytes } : {}),
              } : {}),
              ...(spillPath ? { stdout_spill_path: spillPath } : {}),
              ...(warning ? { warning } : {}),
              ...(ptc ? { tool_calls_made: cell.toolCalls, max_parallel_tool_calls: cell.maxParallelObserved, ptc: true } : {}),
              kernel_reused: reused,
              kernel_reset: reset,
              kernel_id: entry.id,
            })
          })()
        },
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const send = () => {
        if (!entry.controlSocket || entry.controlSocket.destroyed) {
          entry.pending = undefined
          settle({
            status: 'error', output: '', error: 'persistent kernel control channel is unavailable', exit_code: -1,
            duration_seconds: roundDuration(started), kernel_reused: reused, kernel_reset: reset, kernel_id: entry.id, kernel_state_lost: true,
          })
          return
        }
        try {
          entry.controlSocket.write(JSON.stringify({ type: 'cell', id: cellId, code, maxOutputBytes: maxBufferBytes }) + '\n')
        } catch (err) {
          entry.pending = undefined
          void this.killEntry(entry)
          settle({ status: 'error', output: '', error: `failed to send cell: ${errText(err)}`, exit_code: -1, duration_seconds: roundDuration(started), kernel_reused: reused, kernel_reset: reset, kernel_id: entry.id, kernel_state_lost: true })
        }
      }
      send()
    })
  }

  private scheduleIdle(entry: KernelEntry): void {
    if (!entry.alive) return
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    entry.idleTimer = setTimeout(() => {
      if (!entry.alive || entry.busy) return
      void this.killEntry(entry)
    }, this.idleTimeoutSec * 1000)
    entry.idleTimer.unref?.()
  }

  private evictIfNeeded(keep: KernelEntry): void {
    while (this.kernels.size > this.maxKernels) {
      let victim: KernelEntry | undefined
      for (const entry of this.kernels.values()) {
        if (entry === keep || entry.busy) continue
        victim = entry
        break
      }
      if (!victim) break
      void this.killEntry(victim)
    }
  }

  private onKernelExit(entry: KernelEntry, code: number, error?: string): void {
    if (!entry.alive) return
    entry.alive = false
    if (this.kernels.get(entry.key) === entry) this.kernels.delete(entry.key)
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined }
    const detail = entry.stderrRing.trim()
    const pending = entry.pending
    entry.pending = undefined
    if (pending) {
      pending.settle({
        type: 'result', id: pending.id, ok: false,
        error: `persistent kernel exited (code ${code}${error ? `: ${error}` : ''})${detail ? `\n${detail}` : ''}`,
        stdout: '', stderr: detail,
      })
    }
    if (entry.cell) closeCell(entry.cell)
    for (const s of entry.toolSockets) { try { s.destroy() } catch { /* ignore */ } }
    entry.toolSockets.clear()
    try { entry.controlSocket?.destroy() } catch { /* ignore */ }
    try { entry.controlServer.close() } catch { /* ignore */ }
    try { entry.toolServer?.close() } catch { /* ignore */ }
    void rm(entry.dir, { recursive: true, force: true }).catch(() => {})
  }

  private async killEntry(entry: KernelEntry): Promise<void> {
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined }
    if (this.kernels.get(entry.key) === entry) this.kernels.delete(entry.key)
    entry.alive = false
    const pending = entry.pending
    entry.pending = undefined
    if (pending) {
      pending.settle({
        type: 'result', id: pending.id, ok: false,
        error: 'persistent kernel terminated', stdout: '', stderr: '',
      })
    }
    if (entry.cell) closeCell(entry.cell)
    for (const s of entry.toolSockets) { try { s.destroy() } catch { /* ignore */ } }
    entry.toolSockets.clear()
    try { entry.controlSocket?.destroy() } catch { /* ignore */ }
    try { entry.controlServer.close() } catch { /* ignore */ }
    try { entry.toolServer?.close() } catch { /* ignore */ }
    try { await entry.handle?.terminate({ graceMs: 250 }) } catch { /* ignore */ }
    await rm(entry.dir, { recursive: true, force: true }).catch(() => {})
  }

  dispose(): void {
    for (const entry of [...this.kernels.values()]) {
      void this.killEntry(entry)
    }
    this.kernels.clear()
    try { process.removeListener('exit', this.exitHandler) } catch { /* ignore */ }
  }
}
