/**
 * execute_code TS/JS sandbox — subprocess-isolated execution.
 * Adapted from similar implementations' ptc-runtime isolation model (the evaluator runs in an independent subprocess, no shared VM context with the host)
 * + Hermes code_execution_tool's timeout/output-truncation/tool-RPC semantics (DEFAULT_TIMEOUT=300s, MAX_STDOUT_BYTES=50KB).
 * Runs user code via `node <temp>.mts`: Node's native type stripping (on by default >=23.6) supports erasable TS syntax
 * (type annotations / interface / type aliases etc.; non-erasable syntax like enum/namespace still needs transform, out of scope for this sandbox).
 * Subprocess isolation guarantees user code can't leak host globals or crash the host process, and a timeout kills it outright.
 *
 * PTC tool bridge (optional): writes a preload module into the sandbox temp dir, exposing `globalThis.tools.<allowlistedTool>(args)` via `node --import bridge.mjs script.mts`;
 * the child process makes JSON-RPC-style calls to the parent over loopback TCP + a random token, and the parent executes tools per the allowlist/budget and returns the parsed value.
 * Intermediate tool results stay inside the script; only the script's stdout is returned to the model.
 */
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { createHash, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { platform } from '@deapth/platform'
import { redactSensitiveText } from '@deapth/redact'
import type { SubprocessService } from '@deapth/execution-subprocess'

/** Adapted from Hermes code_execution_tool.DEFAULT_TIMEOUT (5 minutes). */
export const DEFAULT_TIMEOUT = 300
/** Adapted from Hermes code_execution_tool.MAX_STDOUT_BYTES (50 KB, head/tail truncated). */
export const MAX_STDOUT_BYTES = 50_000
/** Hard cap on the raw output buffer (8 MB): prevents a malicious/runaway script from blowing up host memory; overflow is dropped but still counted in the total bytes. */
export const MAX_BUFFER_BYTES = 8 * 1024 * 1024
/** Hard cap on spillover files (same as Hermes MAX_SPILLED_STDOUT_BYTES = 5 MB). */
export const MAX_SPILLED_OUTPUT_BYTES = 5_000_000
/** Default PTC tool-call budget (adapted from Hermes max_tool_calls=50). */
export const DEFAULT_MAX_TOOL_CALLS = 50

export interface SandboxToolBridge {
  /** Allowlisted tool names exposed as `globalThis.tools.<name>(args)`. */
  tools: readonly string[]
  /** Maximum nested tool calls per run (default 50). */
  maxToolCalls?: number
  /** Tools allowed to overlap concurrently (read-only); other tools run exclusively/serially (default []). */
  parallelTools?: readonly string[]
  /** Maximum overlapping nested calls for parallelTools (default 4). */
  maxParallelCalls?: number
  /** Parent-side dispatch callback; must enforce the same policy/approval/sandbox chain as native tool calls. */
  dispatch: (name: string, args: unknown, signal?: AbortSignal) => Promise<unknown>
}

export interface SandboxOptions {
  /** Execution mode: project = session working dir; strict = isolated temp dir (default project). */
  mode?: 'project' | 'strict'
  /** Working directory (when mode=project; default = process cwd). */
  cwd?: string
  /** Timeout seconds (default 300). */
  timeout?: number
  /** Per-stream head+tail truncation budget for stdout/stderr (bytes, default 50000 = 50 KB). */
  maxStdoutBytes?: number
  /** Hard cap on the raw output buffer (bytes, default 8 MiB, to prevent OOM). */
  maxBufferBytes?: number
  /** Spillover dir for full output when over the cap (e.g. <home>/states/cache/exec); no spill by default. */
  spillDir?: string
  /** Hard cap on spillover files (bytes, default 5,000,000). */
  spillMaxBytes?: number
  /** Platform sandbox prefix (sandbox-exec / bwrap): placed before the node executable. */
  sandboxPrefix?: { command: string; args: string[] }
  /** Subprocess seam (ctx.subprocess); execute_code creates managed processes through it (no direct spawn). */
  subprocess?: SubprocessService
  /** Cancellation signal: on abort, force-kill the execution process / tool bridge (for tool-call Stop/interrupt). */
  signal?: AbortSignal
  /** Optional Hermes-style PTC tool bridge: child script can call allowlisted tools via global `tools`. */
  toolBridge?: SandboxToolBridge
}

export interface SandboxResult {
  status: 'success' | 'timeout' | 'error'
  /** Merged stderr + truncated stdout text. */
  output: string
  error?: string
  exit_code: number
  duration_seconds: number
  stdout_truncated?: boolean
  stdout_bytes_total?: number
  /** Nested tool calls actually issued this run (only when the PTC bridge is enabled). */
  tool_calls_made?: number
  /** Set when the PTC bridge was exercised (for audit/diagnostics). */
  ptc?: boolean
  /** Max parallel nested calls observed this run. */
  max_parallel_tool_calls?: number
  /** Spillover path of the full output when over the cap. */
  stdout_spill_path?: string
  /** Output truncation/spillover hint (with a path you can read_file directly). */
  warning?: string
  /** Bytes beyond the inline budget (estimate). */
  stdout_bytes_omitted?: number
  /** Whether it was terminated by an external cancel signal. */
  cancelled?: boolean
}

/** Truncate by UTF-8 bytes head(40%)/tail(60%), multibyte cut points land as � (adapted from Hermes errors="replace"). */
function headTailBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return { text, truncated: false }
  const head = Math.floor(maxBytes * 0.4)
  const tail = maxBytes - head
  const notice = `\n… [输出截断：共 ${buf.length} 字节，省略中间 ${buf.length - maxBytes} 字节] …\n`
  const headStr = buf.subarray(0, head).toString('utf8')
  const tailStr = buf.subarray(buf.length - tail).toString('utf8')
  return { text: headStr + notice + tailStr, truncated: true }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Subprocess preload module: establishes a loopback RPC connection and exposes globalThis.tools (allowlisted functions). */
export const PTC_BRIDGE_PRELOAD = `import net from 'node:net'

const host = process.env.DEAPTH_PTC_HOST || '127.0.0.1'
const port = Number(process.env.DEAPTH_PTC_PORT || 0)
const token = process.env.DEAPTH_PTC_TOKEN || ''
let names = []
try { names = JSON.parse(process.env.DEAPTH_PTC_TOOLS || '[]') } catch { /* ignore malformed env */ }

class ToolCallError extends Error {
  constructor(message, toolName) {
    super(message)
    this.name = 'ToolCallError'
    this.toolName = toolName || ''
  }
}
globalThis.ToolCallError = ToolCallError

const pending = new Map()
let nextId = 1
let buffer = ''
let currentCellId = null
globalThis.__deapthPtcSetCell = (id) => { currentCellId = id }
const socket = net.connect(port, host)
socket.unref()

function rejectAll(error) {
  for (const [, p] of pending) p.reject(error)
  pending.clear()
  try { socket.unref() } catch { /* ignore */ }
}
socket.on('data', (chunk) => {
  buffer += chunk.toString('utf8')
  let idx
  while ((idx = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, idx)
    buffer = buffer.slice(idx + 1)
    if (!line.trim()) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    const p = pending.get(msg.id)
    if (!p) continue
    pending.delete(msg.id)
    if (pending.size === 0) socket.unref()
    if (msg.ok) p.resolve(msg.value)
    else p.reject(new ToolCallError(String(msg.error || 'tool call failed'), String(msg.tool || p.toolName || '')))
  }
})
socket.on('error', (err) => rejectAll(err instanceof Error ? err : new Error(String(err))))
socket.on('close', () => rejectAll(new Error('execute_code tool bridge closed')))
process.on('exit', () => { try { socket.destroy() } catch { /* ignore */ } })

function call(tool, args) {
  if (args === undefined) args = {}
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return Promise.reject(new ToolCallError('tool arguments must be a JSON object', tool))
  }
  return new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject, toolName: tool })
    socket.ref()
    try {
      socket.write(JSON.stringify({ type: 'call', id, token, cellId: currentCellId, tool, args }) + '\\n')
    } catch (e) {
      pending.delete(id)
      if (pending.size === 0) socket.unref()
      reject(e)
    }
  })
}

const tools = Object.create(null)
for (const name of names) {
  if (typeof name !== 'string' || name.length === 0) continue
  Object.defineProperty(tools, name, {
    value: (args) => call(name, args),
    enumerable: true,
    configurable: false,
    writable: false,
  })
}
globalThis.tools = tools
`

/** Write the full output (after redaction) into spillDir when over the cap, returning the path (best-effort). */
export async function spillFullOutput(text: string, spillDir: string | undefined, maxBytes = MAX_SPILLED_OUTPUT_BYTES): Promise<string | undefined> {
  if (!spillDir) return undefined
  try {
    let stored = text
    if (Buffer.byteLength(stored, 'utf8') > maxBytes) {
      stored = stored.slice(0, maxBytes) + `\n\n[... spill capped at ${maxBytes.toLocaleString()} bytes ...]`
    }
    stored = redactSensitiveText(stored)
    const digest = createHash('sha256').update(stored, 'utf8').digest('hex').slice(0, 12)
    await mkdir(spillDir, { recursive: true, mode: 0o700 })
    const path = join(spillDir, `stdout-${digest}.txt`)
    await writeFile(path, stored, { encoding: 'utf8', mode: 0o600 })
    return path
  } catch {
    return undefined
  }
}

/**
 * Execute a snippet of TS/JS code, returning stdout/result.
 * Each call is a fresh subprocess (no persistent state); `reset` semantics are up to the caller, there's naturally no residual state here.
 */
export async function runCode(code: string, opts: SandboxOptions = {}): Promise<SandboxResult> {
  const started = Date.now()
  const timeout = opts.timeout && opts.timeout > 0 ? opts.timeout : DEFAULT_TIMEOUT
  const maxStdoutBytes = opts.maxStdoutBytes && opts.maxStdoutBytes > 0 ? opts.maxStdoutBytes : MAX_STDOUT_BYTES
  const maxBufferBytes = opts.maxBufferBytes && opts.maxBufferBytes > 0 ? opts.maxBufferBytes : MAX_BUFFER_BYTES
  const mode = opts.mode === 'strict' ? 'strict' : 'project'
  const projectCwd = opts.cwd ? resolve(opts.cwd) : process.cwd()
  const toolBridge = opts.toolBridge
  const bridgeTools = [...new Set((toolBridge?.tools ?? []).filter((n) => typeof n === 'string' && n.length > 0 && n.length <= 128))]
  const maxToolCalls = toolBridge?.maxToolCalls && toolBridge.maxToolCalls > 0 ? Math.trunc(toolBridge.maxToolCalls) : DEFAULT_MAX_TOOL_CALLS
  const maxParallelCalls = toolBridge?.maxParallelCalls && toolBridge.maxParallelCalls > 0 ? Math.trunc(toolBridge.maxParallelCalls) : 4
  const parallelTools = new Set((toolBridge?.parallelTools ?? []).filter((n) => typeof n === 'string'))

  // isolated temp dir: script files land here; in strict mode it's also the run cwd.
  let sandboxDir: string
  try {
    sandboxDir = await mkdtemp(join(tmpdir(), 'deapth-exec-'))
  } catch (err) {
    return {
      status: 'error',
      output: '',
      error: `sandbox temp dir failed: ${errText(err)}`,
      exit_code: -1,
      duration_seconds: roundDuration(started),
    }
  }
  const scriptPath = join(sandboxDir, 'script.mts')
  const bridgePath = join(sandboxDir, 'deapth-ptc-bridge.mjs')
  const runCwd = mode === 'strict' ? sandboxDir : projectCwd

  try {
    await writeFile(scriptPath, code, 'utf8')
  } catch (err) {
    await rm(sandboxDir, { recursive: true, force: true }).catch(() => {})
    return {
      status: 'error',
      output: '',
      error: `sandbox write failed: ${errText(err)}`,
      exit_code: -1,
      duration_seconds: roundDuration(started),
    }
  }

  const subprocess = opts.subprocess
  if (!subprocess) {
    await rm(sandboxDir, { recursive: true, force: true }).catch(() => {})
    return { status: 'error', output: '', error: 'SUBPROCESS_UNAVAILABLE: runCode requires ctx.subprocess', exit_code: -1, duration_seconds: roundDuration(started) }
  }
  if (opts.signal?.aborted) {
    await rm(sandboxDir, { recursive: true, force: true }).catch(() => {})
    return { status: 'error', output: '', error: 'execute_code cancelled', exit_code: -1, duration_seconds: roundDuration(started), cancelled: true }
  }

  // PTC tool bridge: enabled only when allowed tools exist and dispatch is provided.
  let bridgeServer: Server | undefined
  let bridgePort = 0
  let bridgeToken = ''
  let bridgeCalls = 0
  let bridgeActiveParallel = 0
  let bridgeExclusiveRunning = false
  let bridgeMaxParallel = 0
  const bridgeSockets = new Set<Socket>()
  const bridgeAbort = new AbortController()
  type BridgeTask = { parallel: boolean; start: () => void }
  const bridgeTasks: BridgeTask[] = []
  const pumpBridge = () => {
    while (bridgeTasks.length > 0) {
      const head = bridgeTasks[0]!
      if (!head.parallel) {
        if (bridgeExclusiveRunning || bridgeActiveParallel > 0) break
        bridgeTasks.shift()
        bridgeExclusiveRunning = true
        head.start()
      } else {
        if (bridgeExclusiveRunning || bridgeActiveParallel >= maxParallelCalls) break
        bridgeTasks.shift()
        bridgeActiveParallel += 1
        if (bridgeActiveParallel > bridgeMaxParallel) bridgeMaxParallel = bridgeActiveParallel
        head.start()
      }
    }
  }
  const releaseBridgeTask = (parallel: boolean) => {
    if (parallel) bridgeActiveParallel = Math.max(0, bridgeActiveParallel - 1)
    else bridgeExclusiveRunning = false
    pumpBridge()
  }
  const closeBridge = () => {
    bridgeTasks.length = 0
    try { bridgeAbort.abort() } catch { /* ignore */ }
    for (const s of bridgeSockets) { try { s.destroy() } catch { /* ignore */ } }
    bridgeSockets.clear()
    try { bridgeServer?.close() } catch { /* ignore */ }
    bridgeServer = undefined
  }
  if (toolBridge && bridgeTools.length && typeof toolBridge.dispatch === 'function') {
    try {
      await writeFile(bridgePath, PTC_BRIDGE_PRELOAD, 'utf8')
      bridgeToken = randomBytes(16).toString('hex')
      bridgeServer = createServer((socket) => {
        bridgeSockets.add(socket)
        let buffer = ''
        const send = (msg: Record<string, unknown>) => {
          if (socket.destroyed) return
          try { socket.write(JSON.stringify(msg) + '\n') } catch { /* socket closed */ }
        }
        socket.on('close', () => { bridgeSockets.delete(socket) })
        socket.on('error', () => { /* client gone; dispatch failures are handled per request */ })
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
            if ((typeof id !== 'string' && typeof id !== 'number') || msg.type !== 'call' || msg.token !== bridgeToken) {
              send({ type: 'result', id: id ?? null, ok: false, error: 'invalid execute_code bridge request' })
              continue
            }
            const toolName = typeof msg.tool === 'string' ? msg.tool : ''
            const fail = (error: string) => send({ type: 'result', id, ok: false, error, tool: toolName })
            if (!bridgeTools.includes(toolName)) { fail(`tool '${toolName}' is not allowed inside execute_code (allowed: ${bridgeTools.join(', ')})`); continue }
            const args = msg.args === undefined ? {} : msg.args
            if (args === null || typeof args !== 'object' || Array.isArray(args)) { fail('tool arguments must be a JSON object'); continue }
            if (bridgeCalls >= maxToolCalls) { fail(`tool call limit exceeded (${maxToolCalls}); only the first ${maxToolCalls} nested calls are allowed per execute_code run`); continue }
            bridgeCalls += 1
            const parallel = parallelTools.has(toolName)
            bridgeTasks.push({
              parallel,
              start: () => {
                let run: Promise<unknown>
                try { run = toolBridge.dispatch(toolName, args, bridgeAbort.signal) }
                catch (error) { run = Promise.reject(error) }
                void Promise.resolve(run).then(
                  (value) => send({ type: 'result', id, ok: true, value: value === undefined ? null : value, tool: toolName }),
                  (error) => fail(String((error as Error)?.message ?? error)),
                ).finally(() => releaseBridgeTask(parallel))
              },
            })
            pumpBridge()
          }
        })
      })
      await new Promise<void>((resolveListen, rejectListen) => {
        bridgeServer!.once('error', rejectListen)
        bridgeServer!.listen(0, '127.0.0.1', () => {
          bridgeServer!.off('error', rejectListen)
          resolveListen()
        })
      })
      const addr = bridgeServer.address()
      bridgePort = typeof addr === 'object' && addr ? addr.port : 0
      if (!bridgePort) throw new Error('PTC bridge failed to allocate a loopback port')
    } catch (err) {
      closeBridge()
      await rm(sandboxDir, { recursive: true, force: true }).catch(() => {})
      return { status: 'error', output: '', error: `PTC bridge startup failed: ${errText(err)}`, exit_code: -1, duration_seconds: roundDuration(started) }
    }
  }
  const bridgeActive = Boolean(bridgeServer)

  return await new Promise<SandboxResult>((resolveResult) => {
    const nodeExe = platform.nodePath || process.execPath
    const sandboxed = opts.sandboxPrefix
    const spawnCmd = sandboxed ? sandboxed.command : nodeExe
    const nodeArgs = bridgeActive ? ['--import', pathToFileURL(bridgePath).href, scriptPath] : [scriptPath]
    const spawnArgs = sandboxed ? [...sandboxed.args, nodeExe, ...nodeArgs] : nodeArgs
    let handle: ReturnType<SubprocessService['spawn']> | undefined
    const cleanup = () => void rm(sandboxDir, { recursive: true, force: true }).catch(() => {})
    try {
      handle = subprocess.spawn({
        command: spawnCmd, args: spawnArgs, cwd: runCwd,
        stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true,
        envMode: 'scrub',
        ...(bridgeActive ? {
          env: {
            DEAPTH_PTC_HOST: '127.0.0.1',
            DEAPTH_PTC_PORT: String(bridgePort),
            DEAPTH_PTC_TOKEN: bridgeToken,
            DEAPTH_PTC_TOOLS: JSON.stringify(bridgeTools),
          },
        } : {}),
        meta: { tool: 'execute_code', ...(bridgeActive ? { ptc: true } : {}) },
      })
    } catch (err) {
      closeBridge()
      cleanup()
      resolveResult({ status: 'error', output: '', error: `spawn failed: ${errText(err)}`, exit_code: -1, duration_seconds: roundDuration(started) })
      return
    }
    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let timedOut = false
    let aborted = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => {
      aborted = true
      try { bridgeAbort.abort() } catch { /* ignore */ }
      void handle?.terminate({ graceMs: 200 }).catch(() => {})
    }
    if (opts.signal?.aborted) onAbort()
    else opts.signal?.addEventListener('abort', onAbort, { once: true })
    const append = (target: 'stdout' | 'stderr', chunk: Buffer) => {
      if (target === 'stdout') {
        stdoutBytes += chunk.length
        if (stdout.length < maxBufferBytes) stdout = (stdout + chunk.toString('utf8')).slice(0, maxBufferBytes)
      } else {
        stderrBytes += chunk.length
        if (stderr.length < maxBufferBytes) stderr = (stderr + chunk.toString('utf8')).slice(0, maxBufferBytes)
      }
    }
    const finish = async (status: SandboxResult['status'], exitCode: number, error?: string) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      closeBridge()
      const out = headTailBytes(stdout, maxStdoutBytes)
      const errOut = headTailBytes(stderr, maxStdoutBytes)
      const truncated = out.truncated || errOut.truncated
      const rawCombined = stderr ? (stdout ? `${stdout}\n--- stderr ---\n${stderr}` : `--- stderr ---\n${stderr}`) : stdout
      const totalBytes = stdoutBytes + stderrBytes
      let output = out.text
      if (errOut.text) output = output ? `${output}\n--- stderr ---\n${errOut.text}` : `--- stderr ---\n${errOut.text}`
      if (status === 'timeout') {
        const notice = `⏰ 脚本超时（${timeout}s），已强杀。`
        output = output ? `${output}\n\n${notice}` : notice
      } else if (aborted) {
        const notice = '⏹ 已取消（cancelled），已终止执行。'
        output = output ? `${output}\n\n${notice}` : notice
      }
      let spillPath: string | undefined
      let warning: string | undefined
      if (truncated) {
        spillPath = await spillFullOutput(rawCombined, opts.spillDir, opts.spillMaxBytes)
        if (spillPath) {
          warning = `execute_code output was truncated (head/tail shown); the script did run. FULL output saved to ${spillPath} — page it with read_file(path="${spillPath}", offset=...) instead of re-running.`
        } else {
          warning = 'execute_code output was truncated; the script did run, but only the captured head/tail output is included. Re-run only with narrower output if the omitted data is required.'
        }
      }
      cleanup()
      void handle?.dispose?.().catch(() => {})
      resolveResult({
        status, output, ...(error ? { error } : {}), exit_code: exitCode,
        duration_seconds: roundDuration(started),
        ...(truncated ? {
          stdout_truncated: true, stdout_bytes_total: totalBytes,
          ...(totalBytes > maxStdoutBytes ? { stdout_bytes_omitted: totalBytes - maxStdoutBytes } : {}),
        } : {}),
        ...(spillPath ? { stdout_spill_path: spillPath } : {}),
        ...(warning ? { warning } : {}),
        ...(aborted ? { cancelled: true } : {}),
        ...(bridgeActive ? { tool_calls_made: bridgeCalls, ptc: true, max_parallel_tool_calls: bridgeMaxParallel } : {}),
      })
    }
    handle.onEvent((ev) => {
      if (ev.type === 'stdout') append('stdout', ev.chunk)
      else if (ev.type === 'stderr') append('stderr', ev.chunk)
    })
    timer = setTimeout(() => {
      timedOut = true
      try { bridgeAbort.abort() } catch { /* ignore */ }
      void handle?.terminate({ graceMs: 300 }).catch(() => {})
    }, timeout * 1000)
    void handle.wait().then((exit) => {
      if (timedOut) return finish('timeout', exit.code ?? -1, `script timed out after ${timeout}s`)
      if (aborted) return finish('error', exit.code ?? -1, 'execute_code cancelled')
      if (exit.error) return finish('error', exit.code ?? -1, `spawn failed: ${exit.error}`)
      if (exit.code !== 0) return finish('error', exit.code ?? -1, `script exited with code ${exit.code}`)
      finish('success', exit.code ?? 0)
    }).catch((err) => finish('error', -1, `spawn failed: ${errText(err)}`))
  })
}
function roundDuration(started: number): number {
  return Math.round((Date.now() - started) / 10) / 100
}

export { KernelManager, type KernelExecuteOptions, type KernelExecuteResult, DEFAULT_KERNEL_IDLE_TIMEOUT, DEFAULT_MAX_SESSION_KERNELS } from './kernel'
