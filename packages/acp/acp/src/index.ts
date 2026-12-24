/**
 * @deapth/acp — the Agent Client Protocol (ACP v1) protocol package (JSON-RPC 2.0 over NDJSON stdio).
 *
 * Shared by Client and Server: NDJSON frame read/write, request/response id correlation, timeout/cancel,
 * server→client request dispatch, -32601 for unknown methods, bad-frame tolerance, and cancel/close cleanup.
 * No external ACP SDK dependency (adapted from Hermes's bare JSON-RPC implementation; behavior matches the reference SDK's semantics).
 */
import type { Readable } from 'node:stream'
import type { Writable } from 'node:stream'

export const ACP_PROTOCOL_VERSION = 1
export const ACP_MAX_FRAME_BYTES = 16 * 1024 * 1024

export class RpcError extends Error {
  constructor(public readonly code: number, message: string, public readonly data?: unknown) {
    super(message)
    this.name = 'RpcError'
  }
}

export const RPC_PARSE_ERROR = -32700
export const RPC_INVALID_REQUEST = -32600
export const RPC_METHOD_NOT_FOUND = -32601
export const RPC_INVALID_PARAMS = -32602
export const RPC_INTERNAL_ERROR = -32603
/** ACP auth-required error code (Hermes-compatible). */
export const ACP_AUTH_REQUIRED = -32000

export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled'

export interface AcpTextContent { type: 'text'; text: string }
export interface AcpImageContent { type: 'image'; data: string; mimeType: string }
export interface AcpResourceLink { type: 'resource_link'; name: string; uri: string; description?: string; mimeType?: string; size?: number }
export interface AcpResourceBlock { type: 'resource'; resource: { uri: string; mimeType?: string; text?: string } }
export interface AcpAudioContent { type: 'audio'; data: string; mimeType: string }
export type AcpContentBlock = AcpTextContent | AcpImageContent | AcpResourceLink | AcpResourceBlock | AcpAudioContent

export interface AcpInitializeParams {
  protocolVersion: number
  clientCapabilities?: Record<string, unknown>
  clientInfo?: { name?: string; title?: string; version?: string }
}
export interface AcpInitializeResult {
  protocolVersion: number
  agentCapabilities?: Record<string, unknown>
  agentInfo?: { name?: string; title?: string; version?: string }
  authMethods?: Array<Record<string, unknown>>
}
export interface AcpNewSessionParams {
  cwd: string
  mcpServers?: Array<Record<string, unknown>>
  additionalDirectories?: string[]
}
export interface AcpNewSessionResult { sessionId: string }
export interface AcpPromptParams { sessionId: string; prompt: AcpContentBlock[] }
export interface AcpPromptResult { stopReason: AcpStopReason }

export interface AcpSessionUpdateNotification {
  sessionId: string
  update: {
    sessionUpdate: string
    content?: AcpContentBlock
    toolCallId?: string
    title?: string
    kind?: string
    status?: string
    name?: string
    rawInput?: unknown
    rawOutput?: unknown
    locations?: unknown[]
    entries?: unknown[]
    [key: string]: unknown
  }
}

export interface AcpPermissionOption { optionId: string; name?: string; kind?: string }
export interface AcpRequestPermissionParams {
  sessionId: string
  toolCall: Record<string, unknown>
  options: AcpPermissionOption[]
}
export interface AcpRequestPermissionResult {
  outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }
}

export interface AcpFsReadParams { sessionId?: string; path: string; line?: number | null; limit?: number | null }
export interface AcpFsReadResult { content: string }
export interface AcpFsWriteParams { sessionId?: string; path: string; content: string }

export interface RpcMessage {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

export interface JsonRpcConnectionOptions {
  /** Max bytes per NDJSON frame (default 16MB). */
  maxFrameBytes?: number
  /** Callback on unparseable / oversized frames (default ignores blank lines; bad frames count into protocolErrors and get a -32700 reply). */
  onProtocolError?: (message: string) => void
}

type RequestHandler = (params: unknown, meta: { id: number | string; method: string }) => unknown | Promise<unknown>
type NotificationHandler = (method: string, params: unknown) => void

interface Pending {
  method: string
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer?: ReturnType<typeof setTimeout>
  cleanup?: () => void
}

/**
 * ACP JSON-RPC 2.0 NDJSON connection (bidirectional: can send request/notification and also respond to / handle the peer's requests).
 * Single-threaded event-driven; stdout/stdin are provided by the caller (client uses child pipes; server uses process stdio or test streams).
 */
export class AcpConnection {
  private buffer: any = Buffer.alloc(0)
  private nextId = 1
  private readonly pending = new Map<number | string, Pending>()
  private readonly requestHandlers = new Map<string, RequestHandler>()
  private readonly notificationHandlers: NotificationHandler[] = []
  private readonly closeListeners: Array<(reason?: string) => void> = []
  private closed = false
  private closeReason?: string
  private detach: Array<() => void> = []
  protocolErrors = 0
  private readonly maxFrameBytes: number

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly opts: JsonRpcConnectionOptions = {},
  ) {
    this.maxFrameBytes = opts.maxFrameBytes ?? ACP_MAX_FRAME_BYTES
  }

  /** Start reading the input stream (idempotent). */
  start(): this {
    if (this.detach.length) return this
    const onData = (chunk: Buffer | string) => this.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const onEnd = () => this.close('input ended')
    const onErr = (err: Error) => { this.protocolError(`input error: ${err.message}`); this.close(`input error: ${err.message}`) }
    this.input.on('data', onData)
    this.input.on('end', onEnd)
    this.input.on('close', onEnd)
    this.input.on('error', onErr)
    // output errors aren't thrown (EPIPE etc. handled by close)
    const onOutErr = (err: Error) => { this.protocolError(`output error: ${err.message}`); this.close(`output error: ${err.message}`) }
    this.output.on('error', onOutErr)
    this.detach = [
      () => this.input.off('data', onData),
      () => this.input.off('end', onEnd),
      () => this.input.off('close', onEnd),
      () => this.input.off('error', onErr),
      () => this.output.off('error', onOutErr),
    ]
    return this
  }

  /** Register a peer-request handler (server→client calls); a thrown RpcError is replied with its code. */
  onRequest(method: string, handler: RequestHandler): () => void {
    this.requestHandlers.set(method, handler)
    return () => { if (this.requestHandlers.get(method) === handler) this.requestHandlers.delete(method) }
  }

  onNotification(handler: NotificationHandler): () => void {
    this.notificationHandlers.push(handler)
    return () => { const i = this.notificationHandlers.indexOf(handler); if (i >= 0) this.notificationHandlers.splice(i, 1) }
  }

  onClose(listener: (reason?: string) => void): () => void {
    if (this.closed) { try { listener(this.closeReason) } catch { /* ignore */ } return () => {} }
    this.closeListeners.push(listener)
    return () => { const i = this.closeListeners.indexOf(listener); if (i >= 0) this.closeListeners.splice(i, 1) }
  }

  get isClosed(): boolean { return this.closed }

  private protocolError(message: string): void {
    this.protocolErrors += 1
    try { this.opts.onProtocolError?.(message) } catch { /* ignore */ }
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    while (true) {
      const idx = this.buffer.indexOf(0x0a)
      if (idx < 0) {
        if (this.buffer.length > this.maxFrameBytes) {
          this.protocolError(`frame exceeds ${this.maxFrameBytes} bytes`)
          this.sendRaw({ jsonrpc: '2.0', id: null, error: { code: RPC_PARSE_ERROR, message: 'frame too large' } })
          this.buffer = Buffer.alloc(0)
        }
        return
      }
      const lineBuf = this.buffer.subarray(0, idx)
      this.buffer = this.buffer.subarray(idx + 1)
      if (lineBuf.length > this.maxFrameBytes) {
        this.protocolError(`frame exceeds ${this.maxFrameBytes} bytes`)
        this.sendRaw({ jsonrpc: '2.0', id: null, error: { code: RPC_PARSE_ERROR, message: 'frame too large' } })
        continue
      }
      const line = lineBuf.toString('utf8').trim()
      if (!line) continue
      this.onLine(line)
    }
  }

  private onLine(line: string): void {
    let msg: RpcMessage
    try {
      msg = JSON.parse(line) as RpcMessage
    } catch (e) {
      this.protocolError(`invalid JSON frame: ${String((e as Error)?.message ?? e)}`)
      this.sendRaw({ jsonrpc: '2.0', id: null, error: { code: RPC_PARSE_ERROR, message: 'invalid JSON frame' } })
      return
    }
    if (!msg || typeof msg !== 'object') {
      this.protocolError('invalid JSON-RPC message')
      return
    }
    this.handleMessage(msg)
  }

  private handleMessage(msg: RpcMessage): void {
    // Response (has id, no method)
    if (msg.method === undefined) {
      if (msg.id === undefined || msg.id === null) return
      const key: number | string = typeof msg.id === 'number' ? msg.id : String(msg.id)
      const p = this.pending.get(key)
      if (!p) return
      this.pending.delete(key)
      p.cleanup?.()
      if (p.timer) clearTimeout(p.timer)
      if (msg.error) {
        p.reject(new RpcError(typeof msg.error.code === 'number' ? msg.error.code : RPC_INTERNAL_ERROR, String(msg.error.message ?? 'ACP RPC error'), msg.error.data))
      } else {
        p.resolve(msg.result)
      }
      return
    }
    if (typeof msg.method !== 'string') return
    // peer request (has id)
    if (msg.id !== undefined && msg.id !== null) {
      const handler = this.requestHandlers.get(msg.method)
      const id = msg.id
      const safeSend = (payload: Record<string, unknown>) => {
        if (this.closed) return
        try { this.sendRaw(payload) } catch { /* connection closed mid-response: contain */ }
      }
      if (!handler) {
        safeSend({ jsonrpc: '2.0', id, error: { code: RPC_METHOD_NOT_FOUND, message: `method not found: ${msg.method}` } })
        return
      }
      void Promise.resolve()
        .then(() => handler(msg.params, { id, method: msg.method as string }))
        .then(
          (result) => safeSend({ jsonrpc: '2.0', id, result: result === undefined ? null : result }),
          (err) => {
            const code = err instanceof RpcError ? err.code : RPC_INTERNAL_ERROR
            const message = String((err as Error)?.message ?? err)
            const data = err instanceof RpcError ? err.data : undefined
            safeSend({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } })
          },
        )
      return
    }
    // peer notification
    for (const h of [...this.notificationHandlers]) {
      try { h(msg.method, msg.params) } catch (e) { this.protocolError(`notification handler failed: ${String((e as Error)?.message ?? e)}`) }
    }
  }

  /** Send a request (with timeout/AbortSignal; rejects when the connection is closed). */
  request<T = unknown>(method: string, params?: unknown, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    if (this.closed) return Promise.reject(new RpcError(RPC_METHOD_NOT_FOUND, `ACP connection closed (${this.closeReason ?? 'closed'})`))
    if (opts.signal?.aborted) return Promise.reject(new RpcError(RPC_INTERNAL_ERROR, `ACP request ${method} aborted`))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let cleanup: (() => void) | undefined
      const fail = (err: Error) => {
        const p = this.pending.get(id)
        if (!p) return
        this.pending.delete(id)
        if (timer) clearTimeout(timer)
        cleanup?.()
        reject(err)
      }
      const pending: Pending = {
        method,
        resolve: (v) => resolve(v as T),
        reject: (e) => reject(e),
      }
      if (opts.timeoutMs && opts.timeoutMs > 0) {
        timer = setTimeout(() => fail(new RpcError(RPC_INTERNAL_ERROR, `ACP ${method} timed out after ${opts.timeoutMs}ms`)), opts.timeoutMs)
        timer.unref?.()
        pending.timer = timer
      }
      if (opts.signal) {
        const onAbort = () => fail(new RpcError(RPC_INTERNAL_ERROR, `ACP ${method} aborted`))
        opts.signal.addEventListener('abort', onAbort, { once: true })
        cleanup = () => opts.signal!.removeEventListener('abort', onAbort)
        pending.cleanup = cleanup
        if (opts.signal.aborted) { fail(new RpcError(RPC_INTERNAL_ERROR, `ACP ${method} aborted`)); return }
      }
      this.pending.set(id, pending)
      try {
        this.sendRaw({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })
      } catch (e) {
        this.pending.delete(id)
        if (timer) clearTimeout(timer)
        cleanup?.()
        reject(e as Error)
      }
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return
    try { this.sendRaw({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }) } catch { /* notification best effort */ }
  }

  respond(id: number | string, result: unknown): void {
    if (this.closed) return
    try { this.sendRaw({ jsonrpc: '2.0', id, result: result === undefined ? null : result }) } catch { /* ignore */ }
  }

  respondError(id: number | string, code: number, message: string, data?: unknown): void {
    if (this.closed) return
    try { this.sendRaw({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } }) } catch { /* ignore */ }
  }

  private sendRaw(msg: Record<string, unknown>): void {
    if (this.closed) throw new RpcError(RPC_METHOD_NOT_FOUND, 'ACP connection closed')
    const line = JSON.stringify(msg) + '\n'
    this.output.write(line)
  }

  /** Actively close the connection: reject all pending, notify listeners; doesn't auto-destroy the underlying streams. */
  close(reason?: string): void {
    if (this.closed) return
    this.closed = true
    this.closeReason = reason
    for (const fn of this.detach) { try { fn() } catch { /* ignore */ } }
    this.detach = []
    const err = new RpcError(RPC_METHOD_NOT_FOUND, `ACP connection closed${reason ? `: ${reason}` : ''}`)
    for (const [id, p] of [...this.pending]) {
      this.pending.delete(id)
      if (p.timer) clearTimeout(p.timer)
      p.cleanup?.()
      try { p.reject(err) } catch { /* ignore */ }
    }
    for (const l of [...this.closeListeners]) { try { l(reason) } catch { /* ignore */ } }
    this.closeListeners.length = 0
  }
}
