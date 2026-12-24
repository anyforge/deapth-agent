/**
 * Streamable HTTP transport: fetch + SSE.
 * Adapted from the Streamable HTTP semantics of tools/mcp/transport.py: POST JSON-RPC, Accept declaring both
 * application/json and text/event-stream; the response can be a single JSON or an SSE stream (event: message).
 * Mcp-Session-Id session affinity is implemented (captured from the first response and sent back on later requests); OAuth token refresh is McpService's job.
 */

import type { McpTool } from './types.ts'

const PROTOCOL_VERSION = '2025-03-26'

interface JsonRpcMessage {
  jsonrpc?: string
  id?: number | string | null
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

function safeJson(text: string): JsonRpcMessage | null {
  try {
    return JSON.parse(text) as JsonRpcMessage
  } catch {
    return null
  }
}

/** Parse SSE text: split into blocks on blank lines, join each block's `data:` lines (ignoring event:/id:/retry: lines). */
function parseSse(text: string): string[] {
  const out: string[] = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    const dataLines: string[] = []
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    if (dataLines.length) out.push(dataLines.join('\n'))
  }
  return out
}

export class HttpMcpClient {
  private nextId = 1
  private sessionId: string | null = null

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string> = {},
  ) {}

  private buildHeaders(): Record<string, string> {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...this.headers,
    }
    if (this.sessionId) h['Mcp-Session-Id'] = this.sessionId
    return h
  }

  async request<T>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++
    const res = await fetch(this.url, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} }),
    })
    const sid = res.headers.get('mcp-session-id')
    if (sid) this.sessionId = sid
    const ct = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`)

    if (ct === 'text/event-stream') {
      for (const data of parseSse(text)) {
        const msg = safeJson(data)
        if (msg && msg.id === id) {
          if (msg.error) throw new Error(msg.error.message ?? JSON.stringify(msg.error))
          return msg.result as T
        }
      }
      throw new Error('no matching JSON-RPC response in SSE stream')
    }
    // single application/json response (or no content-type)
    const msg = safeJson(text)
    if (!msg) throw new Error('empty/invalid JSON-RPC response')
    if (msg.error) throw new Error(msg.error.message ?? JSON.stringify(msg.error))
    return msg.result as T
  }

  async notify(method: string, params?: unknown): Promise<void> {
    await fetch(this.url, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify({ jsonrpc: '2.0', method, params: params ?? {} }),
    })
  }

  async initialize(): Promise<unknown> {
    const result = await this.request('initialize', {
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

  // SSE responses are parsed as whole text (no long-lived event streams); token refresh is handled by McpService.ensureFreshToken.
  close(): void {}
}
