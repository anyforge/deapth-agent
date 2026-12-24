/**
 * @deapth/acp-client — an ACP subagent provider (an external ACP agent used as a subagent).
 *
 * References Hermes `agent/acp_client.py` (NDJSON JSON-RPC client robustness / --acp probing / fs / permissions / model fallback)
 * + the reference implementation `subagent-acp` (fresh process, reap-before-publish failures, all capabilities false, immediate cancel settle,
 * EOF grace → terminate the whole process tree exit ladder). Cross-process goes through `ctx.subprocess`.
 */
import { accessSync, constants, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { appendOutputContract, buildRetryMessage, coerceOutputSchema, validateOutput } from '@deapth/delegate'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { Context, Service } from '@deapth/cordis'
import '@deapth/subagents'
import '@deapth/execution-subprocess'
import '@deapth/session-store'
import type { SubagentCapabilities, SubagentContinueRequest, SubagentProvider, SubagentStartRequest, SubagentStartResult } from '@deapth/subagents'
import {
  AcpConnection,
  ACP_PROTOCOL_VERSION,
  RPC_INVALID_PARAMS,
  RpcError,
  type AcpContentBlock,
  type AcpFsReadParams,
  type AcpFsWriteParams,
  type AcpInitializeResult,
  type AcpNewSessionResult,
  type AcpPermissionOption,
  type AcpPromptResult,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpStopReason,
} from '@deapth/acp'
import type { SubprocessHandle, SubprocessService } from '@deapth/execution-subprocess'
import { SessionId } from '@deapth/session'

export interface AcpProviderConfig {
  /** ctx.subagents registration name (default `acp`). */
  id: string
  /** The external ACP agent executable. */
  command: string
  args?: string[]
  /** Override cwd (absolute, accessible); defaults to inheriting the parent session's cwd. */
  cwd?: string
  /** session/request_permission auto-answer: reject (default) | allow. */
  permission?: 'reject' | 'allow'
  /** Explicit child env vars (merged over the scrubbed environment). */
  env?: Record<string, string>
  /** Milliseconds to wait for cooperative exit after stdin EOF (default 6000). */
  eofGraceMs?: number
  /** Milliseconds to wait for force-kill after SIGTERM (default 3000). */
  disposeGraceMs?: number
  /** Handshake timeout in ms (initialize + session/new + optional model set, default 15000). */
  startupTimeoutMs?: number
  /** Whether to allow the child's fs/read_text_file (default false; only responds after declaring the capability). */
  fsRead?: boolean
  /** Whether to allow the child's fs/write_text_file (default false; confined to cwd). */
  fsWrite?: boolean
  /** If args contain --acp, whether to probe it first via `command --help` (default true). */
  probeAcp?: boolean
  label?: string
}

export interface AcpClientConfig {
  providers?: AcpProviderConfig[]
}

const probeCache = new Map<string, boolean | undefined>()

function isDirectoryAccessible(path: string): boolean {
  try {
    if (!statSync(path).isDirectory()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch { return false }
}

function assertUsableCwd(cwd: string, label: string): string {
  if (!isAbsolute(cwd)) throw new Error(`ACP ${label} must be an absolute path: ${cwd}`)
  if (!isDirectoryAccessible(cwd)) throw new Error(`ACP ${label} is not an accessible directory: ${cwd}`)
  return cwd
}

function mapStopReason(reason: AcpStopReason | string): { status: SubagentStartResult['status']; error?: string } {
  switch (reason) {
    case 'end_turn': return { status: 'completed' }
    case 'max_tokens': return { status: 'failed', error: 'MAX_TOKENS: ACP child stopped at max_tokens (not completed)' }
    case 'refusal': return { status: 'failed', error: 'REFUSAL: ACP child refused the request' }
    case 'cancelled': return { status: 'stopped' }
    case 'max_turn_requests': return { status: 'failed', error: 'MAX_TURN_REQUESTS: ACP child exhausted its turn budget' }
    default: return { status: 'failed', error: `UNKNOWN_STOP_REASON: ACP child ended with '${String(reason)}'` }
  }
}

function contentText(content: unknown): string {
  if (!content || typeof content !== 'object') return ''
  const c = content as { type?: string; text?: string }
  return c.type === 'text' && typeof c.text === 'string' ? c.text : ''
}

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.deapth-acp-${process.pid}.tmp`
  writeFileSync(tmp, content, 'utf8')
  // renameSync import local? use fs rename via write then rename; keep simple direct rename
  try { renameSync(tmp, path) } catch { writeFileSync(path, content, 'utf8') }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

class AcpSubagentProvider implements SubagentProvider {
  readonly name: string
  readonly capabilities: SubagentCapabilities = {
    outputSchema: true, toolFilter: true, depthLimit: true, persona: true,
    background: true, continue: true, steer: true, inheritsParentContext: false,
  }
  private readonly active = new Map<string, { queue: string[]; stop: () => void }>()
  private readonly history = new Map<string, { result: string; schema?: Record<string, unknown> }>()

  constructor(
    readonly id: string,
    private readonly ctx: Context,
    private readonly config: AcpProviderConfig,
  ) {
    this.name = config.label ?? `ACP ${config.command}`
  }

  private resolveCwd(req: SubagentStartRequest): string {
    if (this.config.cwd) return assertUsableCwd(this.config.cwd, 'configured cwd')
    const parentId = req.parentSessionId
    if (!parentId) throw new Error('subagent-acp: no working directory for the child — configure cwd or delegate from a parent session that has one')
    const parent = this.ctx.sessions.get(SessionId(parentId))
    const cwd = parent?.header?.cwd
    if (!cwd) throw new Error('subagent-acp: parent session has no working directory; configure cwd or set parent cwd')
    return assertUsableCwd(cwd, 'parent session cwd')
  }

  private async probeSupported(): Promise<void> {
    const args = this.config.args ?? []
    if ((this.config.probeAcp ?? true) === false || !args.includes('--acp')) return
    const key = `${this.config.command}\0${args.join('\0')}`
    let verdict = probeCache.get(key)
    if (verdict === undefined) {
      try {
        const h = this.ctx.subprocess.spawn({
          command: this.config.command, args: [...args.filter((a) => a !== '--acp'), '--help'], stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', envMode: 'scrub',
          capture: { maxBytes: 65536 },
        })
        const exited = await Promise.race([h.wait(), sleep(5000).then(() => null)])
        if (!exited) { void h.terminate({ graceMs: 300 }).catch(() => {}); verdict = undefined }
        else if (exited.code === 0) {
          const out = h.collected('stdout').text
          verdict = /(?:^|[\s\[])--acp(?:[\s=\],]|$)/m.test(out)
        } else verdict = undefined
        await h.dispose().catch(() => {})
      } catch { verdict = undefined }
      probeCache.set(key, verdict)
    }
    if (verdict === false) throw new Error(`ACP_UNSUPPORTED: ${this.config.command} --help does not advertise --acp`)
  }

  async start(req: SubagentStartRequest): Promise<SubagentStartResult> {
    if (req.signal?.aborted) throw new Error('subagent request was aborted before the ACP child started')
    const cwd = this.resolveCwd(req)
    let schema: Record<string, unknown> | undefined
    if (req.outputSchema !== undefined && req.outputSchema !== null) {
      const coerced = coerceOutputSchema(req.outputSchema)
      if (coerced.error) throw new Error(`ACP output_schema invalid: ${coerced.error}`)
      schema = coerced.schema
    }
    await this.probeSupported()
    if (req.signal?.aborted) throw new Error('subagent request was aborted before the ACP child started')

    const eofGraceMs = Math.max(1, this.config.eofGraceMs ?? 6000)
    const disposeGraceMs = Math.max(1, this.config.disposeGraceMs ?? 3000)
    const startupTimeoutMs = Math.max(100, this.config.startupTimeoutMs ?? 15000)
    const subprocess = this.ctx.subprocess as SubprocessService
    let handle: SubprocessHandle
    try {
      handle = subprocess.spawn({
        command: this.config.command, args: this.config.args ?? [], cwd,
        env: this.config.env ?? {}, envMode: 'scrub',
        stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', windowsHide: true,
        meta: { service: 'acp', provider: this.id, parentSessionId: req.parentSessionId ?? null },
      })
    } catch (e) {
      throw new Error(`subagent-acp: spawn failed: ${String((e as Error)?.message ?? e)}`)
    }
    if (!handle.stdin || !handle.stdout) {
      await this.disposeChild(handle, eofGraceMs, disposeGraceMs)
      throw new Error('subagent-acp: subprocess implementation dropped a piped protocol stream')
    }
    let stderrTail = ''
    const offEvents = handle.onEvent((ev) => {
      if (ev.type === 'stderr') {
        stderrTail = (stderrTail + ev.chunk.toString('utf8')).slice(-4000)
      }
    })
    const conn = new AcpConnection(handle.stdout as unknown as import('node:stream').Readable, handle.stdin as unknown as import('node:stream').Writable, {
      onProtocolError: (msg) => { try { this.ctx.logger?.warn?.('acp-client protocol error: %s', msg) } catch { /* ignore */ } },
    }).start()
    let sessionId: string | undefined
    let cancelled = false
    let cancelReason = ''
    let cancelResolve!: () => void
    const cancelPromise = new Promise<void>((r) => { cancelResolve = r })
    const requestCancel = (reason: string) => {
      if (cancelled) return
      cancelled = true
      cancelReason = reason
      cancelResolve()
      if (sessionId) conn.notify('session/cancel', { sessionId })
    }
    const onAbort = () => requestCancel('request aborted')
    req.signal?.addEventListener('abort', onAbort, { once: true })

    let output = ''
    let initCapabilities = false
    const toolNames = new Map<string, string>()
    const historyKey = String((req.meta as { subagent_id?: string } | undefined)?.subagent_id ?? '')
    const allowedToolSet = req.resolvedTools && req.resolvedTools.length ? new Set(req.resolvedTools) : null
    let toolViolation = ''
    conn.onNotification((method, params) => {
      if (method === 'session/update') {
        try { req.callbacks?.onActivity?.() } catch { /* ignore */ }
        const p = params as { sessionId?: string; update?: Record<string, any> }
        const update = p?.update
        if (!update) return
        if (sessionId && p?.sessionId && p.sessionId !== sessionId) return
        if (update.sessionUpdate === 'agent_message_chunk') {
          const t = contentText(update.content)
          if (t) output += t
        } else if (update.sessionUpdate === 'agent_thought_chunk') {
          const t = contentText(update.content)
          if (t) { try { req.callbacks?.onThinking?.(t) } catch { /* ignore */ } }
        } else if (update.sessionUpdate === 'tool_call') {
          const id = String(update.toolCallId ?? update.tool_call_id ?? `tc-${toolNames.size + 1}`)
          const toolNameKnown = typeof update.toolName === 'string' ? update.toolName : typeof update.name === 'string' ? update.name : ''
          const name = String(update.name ?? update.toolName ?? update.title ?? update.kind ?? 'tool')
          if (allowedToolSet && toolNameKnown && !allowedToolSet.has(toolNameKnown)) {
            toolViolation = `TOOL_FILTER_DENIED: ACP child attempted disallowed tool '${toolNameKnown}'`
            requestCancel('tool filter violation')
            return
          }
          toolNames.set(id, name)
          try { req.callbacks?.onToolStart?.({ id, name, ...(update.rawInput !== undefined ? { args: update.rawInput as Record<string, unknown> } : {}) }) } catch { /* ignore */ }
        } else if (update.sessionUpdate === 'tool_call_update') {
          const id = String(update.toolCallId ?? update.tool_call_id ?? '')
          if (id) {
            const name = toolNames.get(id) ?? String(update.name ?? update.title ?? 'tool')
            const status = String(update.status ?? '')
            if (status === 'completed' || status === 'failed' || status === 'cancelled') {
              const out = typeof update.rawOutput === 'string' ? update.rawOutput : update.rawOutput !== undefined ? JSON.stringify(update.rawOutput) : contentText(update.content)
              try { req.callbacks?.onToolEnd?.({ id, name, isError: status === 'failed', ...(out ? { content: String(out).slice(0, 2000) } : {}) }) } catch { /* ignore */ }
            }
          }
        }
        return
      }
      if (method === 'session/request_permission' || method === 'fs/read_text_file' || method === 'fs/write_text_file') return
    })

    conn.onRequest('session/request_permission', async (params) => {
      const p = (params ?? {}) as AcpRequestPermissionParams
      const options = Array.isArray(p.options) ? p.options : []
      if ((this.config.permission ?? 'reject') === 'allow') {
        const allow = options.find((o: AcpPermissionOption) => o.kind === 'allow_once' || o.kind === 'allow_always' || o.kind === 'allow')
        if (allow) return { outcome: { outcome: 'selected', optionId: allow.optionId } } satisfies AcpRequestPermissionResult
      }
      return { outcome: { outcome: 'cancelled' } } satisfies AcpRequestPermissionResult
    })

    const confinedPath = (raw: string): string => {
      const p = resolve(cwd, raw)
      const rel = relative(cwd, p)
      if (rel.startsWith('..') || isAbsolute(rel)) throw new RpcError(RPC_INVALID_PARAMS, `path escapes ACP session cwd: ${raw}`)
      return p
    }
    if (this.config.fsRead === true) {
      conn.onRequest('fs/read_text_file', async (params) => {
        const p = (params ?? {}) as AcpFsReadParams
        if (typeof p.path !== 'string' || !p.path) throw new RpcError(RPC_INVALID_PARAMS, 'path is required')
        const path = confinedPath(p.path)
        let content = readFileSync(path, 'utf8')
        if (typeof p.line === 'number' && p.line >= 1) {
          const lines = content.split('\n')
          const start = p.line - 1
          const end = typeof p.limit === 'number' && p.limit > 0 ? start + p.limit : undefined
          content = lines.slice(start, end).join('\n')
        }
        return { content }
      })
    }
    if (this.config.fsWrite === true) {
      conn.onRequest('fs/write_text_file', async (params) => {
        const p = (params ?? {}) as AcpFsWriteParams
        if (typeof p.path !== 'string' || !p.path) throw new RpcError(RPC_INVALID_PARAMS, 'path is required')
        if (typeof p.content !== 'string') throw new RpcError(RPC_INVALID_PARAMS, 'content is required')
        const path = confinedPath(p.path)
        atomicWrite(path, p.content)
        return null
      })
    }

    // process exited early: fail the connection's pending immediately (stdout close also triggers this)
    void handle.wait().then((exit) => {
      conn.close(`ACP child exited (code ${exit.code ?? 'null'}${exit.error ? `, ${exit.error}` : ''})`)
    }).catch(() => { conn.close('ACP child wait failed') })

    const raceStartup = <T>(p: Promise<T>): Promise<T> => Promise.race([
      p,
      cancelPromise.then((): never => { throw new Error('subagent cancelled before the ACP session started') }),
    ])

    let result: SubagentStartResult
    try {
      try {
        const initRes = await raceStartup(conn.request<AcpInitializeResult>('initialize', {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: this.config.fsRead === true, writeTextFile: this.config.fsWrite === true } },
          clientInfo: { name: 'deapth-agent', version: '1.0.2' },
        }, { timeoutMs: startupTimeoutMs }))
        initCapabilities = Boolean((initRes as { agentCapabilities?: { promptCapabilities?: { image?: boolean } } } | undefined)?.agentCapabilities?.promptCapabilities?.image)
        const session = await raceStartup(conn.request<AcpNewSessionResult>('session/new', { cwd, mcpServers: [] }, { timeoutMs: startupTimeoutMs }))
        const sid = session && typeof session.sessionId === 'string' ? session.sessionId : ''
        if (!sid) throw new Error('ACP child published without a session id')
        sessionId = sid
        if (cancelled) throw new Error('subagent cancelled before the ACP session started')
        if (req.model && req.model.trim()) await this.applyModel(conn, sid, req.model.trim(), startupTimeoutMs, raceStartup)
        if (cancelled) throw new Error('subagent cancelled before the ACP prompt started')
      } catch (e) {
        if (cancelled) throw new Error('subagent request was aborted before the ACP child started')
        const msg = String((e as Error)?.message ?? e)
        if (stderrTail.trim()) throw new Error(`ACP startup failed: ${msg}\n[stderr] ${stderrTail.trim().slice(-1000)}`)
        throw new Error(`ACP startup failed: ${msg}`)
      }

      let basePrompt = req.prompt || req.goal || ''
      if (allowedToolSet) basePrompt = `[Tool restriction] Use ONLY these tools: ${[...allowedToolSet].join(', ')}.\n\n${basePrompt}`
      if (req.role === 'orchestrator') basePrompt = `[Role] You are an orchestrator subagent (depth-limited).\n\n${basePrompt}`
      if (req.instructions) basePrompt = `${req.instructions}\n\n${basePrompt}`
      const textPrompt = schema ? appendOutputContract(basePrompt, schema) : basePrompt
      const blocks: AcpContentBlock[] = [{ type: 'text', text: textPrompt }]
      if (req.images?.length) {
        if (!initCapabilities) throw new Error('ACP child does not advertise inline image prompt support')
        for (const imgPath of req.images) {
          const ext = String(imgPath).toLowerCase().split('.').pop() ?? ''
          const mime = ext === 'png' ? 'image/png' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : ''
          if (!mime) throw new Error(`ACP image prompt unsupported file extension: ${imgPath}`)
          try {
            blocks.push({ type: 'image', data: readFileSync(imgPath).toString('base64'), mimeType: mime })
          } catch (e) {
            throw new Error(`ACP image prompt read failed (${imgPath}): ${String((e as Error)?.message ?? e)}`)
          }
        }
      }
      const runPromptOnce = async (promptBlocks: AcpContentBlock[]): Promise<{ kind: 'result'; r: AcpPromptResult } | { kind: 'cancelled' } | { kind: 'error'; message: string }> => {
        output = ''
        const promptPromise = conn.request<AcpPromptResult>('session/prompt', { sessionId, prompt: promptBlocks }, {})
        try {
          const settled = await Promise.race([
            promptPromise.then((r) => ({ kind: 'result' as const, r })),
            cancelPromise.then(() => ({ kind: 'cancelled' as const })),
          ])
          return settled
        } catch (e) {
          if (cancelled) return { kind: 'cancelled' }
          return { kind: 'error', message: String((e as Error)?.message ?? e) }
        }
      }
      const steerEntry = { queue: [] as string[], stop: () => requestCancel('stopped by parent') }
      if (historyKey) this.active.set(historyKey, steerEntry)
      let first = await runPromptOnce(blocks)
      // steering: append prompts to the same ACP session after the current response ends (queued course-correction), outputs concatenated
      while (first.kind === 'result' && !cancelled && !toolViolation && steerEntry.queue.length) {
        const steerMsg = steerEntry.queue.shift()!
        const prev = output
        const next = await runPromptOnce([{ type: 'text', text: steerMsg }])
        const nextText = output
        output = prev && nextText ? `${prev}\n\n${nextText}` : (prev || nextText)
        first = next
      }
      if (historyKey) this.active.delete(historyKey)
      if (toolViolation) {
        result = { text: output, status: 'failed', ...(sessionId ? { sessionId } : {}), error: toolViolation }
      } else if (first.kind === 'cancelled') {
        result = { text: output, status: 'stopped', ...(sessionId ? { sessionId } : {}), error: `cancelled: ${cancelReason}` }
      } else if (first.kind === 'error') {
        result = { text: output, status: 'failed', ...(sessionId ? { sessionId } : {}), error: `ACP prompt failed: ${first.message}` }
      } else {
        const mapped = mapStopReason(first.r?.stopReason)
        if (schema && mapped.status === 'completed') {
          let verdict = validateOutput(output, schema)
          let finalText = output
          if (!verdict.valid) {
            // exactly-once corrective retry: the error text + contract re-appended (same ACP session)
            const retryPrompt = appendOutputContract(buildRetryMessage(verdict.errors), schema)
            const retry = await runPromptOnce([{ type: 'text', text: retryPrompt }])
            if (retry.kind === 'cancelled') {
              result = { text: output, status: 'stopped', ...(sessionId ? { sessionId } : {}), error: `cancelled: ${cancelReason}`, schemaValid: false, schemaErrors: verdict.errors }
              return result
            }
            if (retry.kind === 'error') {
              result = { text: output, status: 'failed', ...(sessionId ? { sessionId } : {}), error: `ACP prompt failed: ${retry.message}`, schemaValid: false, schemaErrors: verdict.errors }
              return result
            }
            const retryMapped = mapStopReason(retry.r?.stopReason)
            if (retryMapped.status !== 'completed') {
              result = { text: output, status: retryMapped.status, ...(sessionId ? { sessionId } : {}), ...(retryMapped.error ? { error: retryMapped.error } : {}), schemaValid: false, schemaErrors: verdict.errors }
              return result
            }
            finalText = output
            verdict = validateOutput(finalText, schema)
          }
          if (verdict.valid) {
            finalText = JSON.stringify(verdict.parsed ?? null)
          } else {
            finalText = `[output_schema validation failed after 1 retry]\n${verdict.errors.map((e) => `- ${e}`).join('\n')}\n\n${finalText}`
          }
          result = { text: finalText, status: 'completed', ...(sessionId ? { sessionId } : {}), schemaValid: verdict.valid, ...(verdict.valid ? {} : { schemaErrors: verdict.errors }) }
        } else {
          result = {
            text: output,
            status: mapped.status,
            ...(sessionId ? { sessionId } : {}),
            ...(mapped.error ? { error: mapped.error } : {}),
          }
        }
      }
      if (historyKey) {
        this.history.set(historyKey, { result: result.text, ...(schema ? { schema } : {}) })
        while (this.history.size > 32) { const k = this.history.keys().next().value; if (k === undefined) break; this.history.delete(k) }
      }
    } finally {
      if (historyKey) this.active.delete(historyKey)
      req.signal?.removeEventListener('abort', onAbort)
      offEvents()
      if (sessionId && !cancelled) {
        // no extra cancel after a normal end / error
      } else if (sessionId && cancelled) {
        conn.notify('session/cancel', { sessionId })
      }
      conn.close('ACP run finished')
      await this.disposeChild(handle, eofGraceMs, disposeGraceMs)
    }
    return result
  }

  steer(subagentId: string, message: string): boolean {
    const entry = this.active.get(subagentId)
    if (!entry) return false
    entry.queue.push(message)
    return true
  }

  stop(subagentId: string, _reason?: string): void {
    this.active.get(subagentId)?.stop()
  }

  async continue(req: SubagentContinueRequest): Promise<SubagentStartResult> {
    const prev = this.history.get(req.subagentId)
    if (!prev) return { text: `[ACP 会话 '${req.subagentId}' 已过期，请重新 spawn]`, status: 'error', error: 'ACP session history not found' }
    const prompt = `Previous response (bounded handoff):\n${prev.result}\n\nFollow-up instruction:\n${req.message}`
    return await this.start({
      ...(req.parentSessionId ? { parentSessionId: req.parentSessionId } : {}),
      goal: 'continue',
      prompt,
      ...(prev.schema ? { outputSchema: prev.schema } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
      callbacks: req.callbacks,
      meta: { subagent_id: req.subagentId },
    })
  }

  private async applyModel(conn: AcpConnection, sessionId: string, model: string, timeoutMs: number, raceStartup: <T>(p: Promise<T>) => Promise<T>): Promise<void> {
    // ACP v1 config option (category/id=model) → legacy session/set_model fallback (adapted from Hermes)
    let firstErr: unknown
    try {
      await raceStartup(conn.request('session/set_config_option', { sessionId, configId: 'model', value: model }, { timeoutMs }))
      return
    } catch (e) { firstErr = e }
    try {
      await raceStartup(conn.request('session/set_model', { sessionId, modelId: model }, { timeoutMs }))
      return
    } catch (e2) {
      throw new Error(`ACP model override '${model}' failed (set_config_option: ${String((firstErr as Error)?.message ?? firstErr)}; set_model: ${String((e2 as Error)?.message ?? e2)})`)
    }
  }

  /** Disposal ladder: stdin EOF → eofGraceMs cooperative-exit wait → terminate(SIGTERM→SIGKILL) → whole-tree exit confirmation. */
  private async disposeChild(handle: SubprocessHandle, eofGraceMs: number, disposeGraceMs: number): Promise<void> {
    try {
      const stdin = handle.stdin as unknown as { end?: () => void } | null
      try { stdin?.end?.() } catch { /* ignore */ }
      try {
        if (handle.exited) return
        const exited = await Promise.race([handle.wait().then(() => true), sleep(eofGraceMs).then(() => false)])
        if (exited) return
        await handle.terminate({ graceMs: disposeGraceMs })
        await Promise.race([handle.wait(), sleep(Math.max(500, disposeGraceMs + 500))])
      } catch { /* ignore */ }
      try { await handle.dispose() } catch { /* ignore */ }
    } catch { /* never throw from cleanup */ }
  }
}

export class AcpClientService extends Service {
  static inject = ['subagents', 'subprocess', 'sessions'] as const
  readonly providers: AcpSubagentProvider[] = []

  constructor(ctx: Context, config: AcpClientConfig = {}) {
    super(ctx, 'acpClient')
    const disposers: Array<() => void> = []
    for (const pc of config.providers ?? []) {
      if (!pc || typeof pc.id !== 'string' || !pc.id.trim() || typeof pc.command !== 'string' || !pc.command.trim()) continue
      const provider = new AcpSubagentProvider(pc.id.trim(), ctx, { ...pc, id: pc.id.trim() })
      this.providers.push(provider)
      try {
        const un = ctx.subagents.registerProvider(provider)
        disposers.push(un)
      } catch (e) {
        try { ctx.logger?.warn?.('acp-client register provider %s failed: %s', pc.id, String((e as Error)?.message ?? e)) } catch { /* ignore */ }
      }
    }
    ctx.effect(() => () => { for (const d of disposers) { try { d() } catch { /* ignore */ } } })
  }
}

export { AcpSubagentProvider }
