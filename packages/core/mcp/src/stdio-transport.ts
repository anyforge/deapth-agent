/**
 * stdio transport: node:child_process spawn + newline-delimited JSON-RPC 2.0.
 * Adapted from the stdio startup and JSON-RPC framing of tools/mcp/transport.py: one JSON per request line,
 * responses framed by stdout newlines; notifications (no id) ignored; stderr kept for connection diagnostics.
 */

import type { McpTool } from './types.ts'
import type { SubprocessHandle, SubprocessService } from '@deapth/execution-subprocess'

export interface InitializeResult {
  protocolVersion?: string
  capabilities?: unknown
  serverInfo?: { name?: string; version?: string }
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
}

interface JsonRpcMessage {
  jsonrpc?: string
  id?: number | string | null
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
  method?: string
  params?: unknown
}

const PROTOCOL_VERSION = '2025-03-26'

export class StdioMcpClient {
  private handle: SubprocessHandle | null = null
  private stderrTail: string[] = []
  private nextId = 1
  private readonly pending = new Map<number, PendingCall>()
  private buffer = ''
  private started = false

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly env: Record<string, string> = {},
    private readonly cwd?: string,
    private readonly subprocess?: SubprocessService,
  ) {}

  async start(): Promise<void> {
    if (this.started) return
    if (!this.subprocess) throw new Error('MCP_SUBPROCESS_UNAVAILABLE: StdioMcpClient requires ctx.subprocess')
    const handle = this.subprocess.spawn({
      command: this.command, args: this.args, ...(this.cwd ? { cwd: this.cwd } : {}),
      env: this.env, envMode: 'scrub',
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', windowsHide: true,
      meta: { service: 'mcp', command: this.command },
    })
    this.handle = handle
    handle.onEvent((ev) => {
      if (ev.type === 'stdout') this.onData(ev.chunk.toString('utf8'))
      else if (ev.type === 'stderr') {
        this.stderrTail.push(ev.chunk.toString('utf8'))
        if (this.stderrTail.length > 40) this.stderrTail.shift()
      } else if (ev.type === 'exit') {
        this.started = false
        const err = new Error(`MCP stdio server exited (code ${ev.exit.code ?? 'null'}${ev.exit.error ? `: ${ev.exit.error}` : ''})`)
        for (const [, p] of this.pending) p.reject(err)
        this.pending.clear()
      }
    })
    if (!handle.pid) {
      const exit = await handle.wait().catch((e) => ({ code: null, signal: null, error: String((e as Error)?.message ?? e) }))
      throw new Error(`MCP stdio server failed to start (${this.command}): ${exit.error ?? 'no pid'}`)
    }
    this.started = true
  }

  private onData(text: string): void {
    this.buffer += text
    let idx: number
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (line) this.onLine(line)
    }
  }

  private onLine(line: string): void {
    let msg: JsonRpcMessage
    try {
      msg = JSON.parse(line) as JsonRpcMessage
    } catch {
      return // ignore non-JSON log lines
    }
    if (msg.id === undefined || msg.id === null) {
      // notifications (no id) ignored: no server→client push listener is currently registered (e.g. tools/list_changed).
      return
    }
    const id = typeof msg.id === 'number' ? msg.id : Number(msg.id)
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    if (msg.error) {
      pending.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)))
    } else {
      pending.resolve(msg.result)
    }
  }

  async request<T>(method: string, params?: unknown): Promise<T> {
    if (!this.started) await this.start()
    const id = this.nextId++
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} })
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
      const stdin = this.handle?.stdin
      if (!stdin) { this.pending.delete(id); reject(new Error('MCP stdio stdin is closed')); return }
      stdin.write(payload + '\n')
    })
  }

  async notify(method: string, params?: unknown): Promise<void> {
    if (!this.started) await this.start()
    const stdin = this.handle?.stdin
    if (!stdin) throw new Error('MCP stdio stdin is closed')
    stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params: params ?? {} }) + '\n')
  }

  async initialize(): Promise<InitializeResult> {
    const result = await this.request<InitializeResult>('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'deapth-mcp', version: '0.1' },
    })
    await this.notify('notifications/initialized')
    return result
  }

  async listTools(): Promise<McpTool[]> {
    const res = await this.request<{ tools?: Array<{ name: string; description?: string; inputSchema?: unknown }> }>(
      'tools/list',
    )
    return (res?.tools ?? []).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))
  }

  /** Call a single MCP tool (tools/call), returning the raw MCP protocol result (content/isError). */
  async callTool(name: string, args?: unknown): Promise<unknown> {
    return this.request('tools/call', { name, arguments: args ?? {} })
  }

  close(): void {
    const h = this.handle
    this.handle = null
    this.started = false
    for (const [, p] of this.pending) p.reject(new Error('MCP stdio client closed'))
    this.pending.clear()
    if (h) void h.terminate({ graceMs: 300 }).catch(() => {})
  }

  stderrText(): string { return this.stderrTail.join('') }
}
