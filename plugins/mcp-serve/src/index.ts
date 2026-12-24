import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

interface McpApi { registerCliCommand(cmd: { name: string; description?: string; usage?: string; run: (args: string[], ctx?: unknown) => number | void | Promise<number | void> }): () => void }

function deapthHome(): string { return process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth') }

interface SessionInfo { id: string; title: string; createdAt?: number; updatedAt?: number; messageCount?: number; path: string }
function listSessions(): SessionInfo[] {
  const root = join(deapthHome(), 'sessions')
  if (!existsSync(root)) return []
  const out: SessionInfo[] = []
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory()) continue
    const dir = join(root, e.name)
    const headerFile = join(dir, 'header.json')
    if (!existsSync(headerFile)) continue
    try {
      const h = JSON.parse(readFileSync(headerFile, 'utf8')) as Record<string, unknown>
      out.push({ id: String(h.id ?? e.name), title: String(h.title ?? h.name ?? e.name), createdAt: typeof h.createdAt === 'number' ? h.createdAt : undefined, updatedAt: typeof h.updatedAt === 'number' ? h.updatedAt : undefined, messageCount: typeof h.messageCount === 'number' ? h.messageCount : undefined, path: dir })
    } catch { /* skip corrupt */ }
  }
  return out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
}
function findSession(id: string): SessionInfo | undefined { return listSessions().find((s) => s.id === id || s.id.startsWith(id)) }
function readEvents(id: string, limit = 50): Array<Record<string, unknown>> | null {
  const s = findSession(id); if (!s) return null
  const file = join(s.path, 'session.jsonl')
  if (!existsSync(file)) return []
  const events: Array<Record<string, unknown>> = []
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try { events.push(JSON.parse(line) as Record<string, unknown>) } catch { /* skip corrupt line */ }
  }
  return events.slice(-Math.max(1, limit))
}
function formatEvent(ev: Record<string, unknown>): string {
  const data = (ev.data ?? {}) as Record<string, unknown>
  const type = String(ev.type ?? '')
  if (type === 'user/message') return `USER: ${String(data.content ?? '')}`
  if (type === 'assistant/message') return `ASSISTANT: ${String(data.content ?? '')}`
  if (type === 'assistant/thinking') return `THINKING: ${String(data.content ?? '').slice(0, 500)}`
  if (type === 'tool/result') return `TOOL ${String(data.name ?? '')}${data.isError ? ' (error)' : ''}: ${String(data.content ?? '').slice(0, 500)}`
  return ''
}
const TOOLS = [
  { name: 'deapth_list_sessions', description: 'List Deapth Agent sessions (most recently updated first).', inputSchema: { type: 'object', properties: { limit: { type: 'integer', default: 20 } } } },
  { name: 'deapth_read_session', description: 'Read recent messages/events of an Deapth session by id (prefix allowed).', inputSchema: { type: 'object', properties: { session_id: { type: 'string' }, limit: { type: 'integer', default: 30 } }, required: ['session_id'] } },
  { name: 'deapth_search_sessions', description: 'Search Deapth session logs for a text query; returns matching sessions with snippets.', inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer', default: 10 } }, required: ['query'] } },
  { name: 'deapth_session_stats', description: 'Show counts/type summary for an Deapth session.', inputSchema: { type: 'object', properties: { session_id: { type: 'string' } }, required: ['session_id'] } },
]
async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
  if (name === 'deapth_list_sessions') {
    const limit = Math.max(1, Math.min(200, Number(args.limit ?? 20) || 20))
    return JSON.stringify(listSessions().slice(0, limit).map((s) => ({ id: s.id, title: s.title, updated_at: s.updatedAt ?? null, created_at: s.createdAt ?? null })), null, 2)
  }
  if (name === 'deapth_read_session') {
    const id = String(args.session_id ?? '').trim(); if (!id) throw new Error('session_id is required')
    const events = readEvents(id, Number(args.limit ?? 30) || 30); if (!events) throw new Error(`session '${id}' not found`)
    return events.map(formatEvent).filter(Boolean).join('\n---\n') || '(no displayable messages)'
  }
  if (name === 'deapth_search_sessions') {
    const q = String(args.query ?? '').trim(); if (!q) throw new Error('query is required')
    const limit = Math.max(1, Math.min(50, Number(args.limit ?? 10) || 10))
    const out: Array<Record<string, unknown>> = []
    for (const s of listSessions()) {
      const file = join(s.path, 'session.jsonl'); if (!existsSync(file)) continue
      const text = readFileSync(file, 'utf8'); const i = text.toLowerCase().indexOf(q.toLowerCase()); if (i < 0) continue
      const all = text.split(/\r?\n/).filter(Boolean); const snippets: string[] = []
      for (const line of all) if (line.toLowerCase().includes(q.toLowerCase())) { snippets.push(line.slice(Math.max(0, i - 120), i + 240)); if (snippets.length >= 3) break }
      out.push({ id: s.id, title: s.title, updated_at: s.updatedAt ?? null, snippets })
      if (out.length >= limit) break
    }
    return JSON.stringify(out, null, 2)
  }
  if (name === 'deapth_session_stats') {
    const id = String(args.session_id ?? '').trim(); if (!id) throw new Error('session_id is required')
    const events = readEvents(id, 100000); if (!events) throw new Error(`session '${id}' not found`)
    const counts: Record<string, number> = {}; for (const e of events) { const t = String(e.type ?? 'unknown'); counts[t] = (counts[t] ?? 0) + 1 }
    return JSON.stringify({ session_id: id, events: events.length, types: counts }, null, 2)
  }
  throw new Error(`unknown Deapth MCP tool '${name}'`)
}
async function runMcpServer(argv: string[]): Promise<void> {
  // --tools: additional read-only tool list (current mode is read-only session tools; terminal/file write tools are never exposed)
  const toolsMode = argv.includes('--tools')
  let initialized = false
  const tools = toolsMode ? [...TOOLS] : TOOLS
  process.stdout.on('error', (e: NodeJS.ErrnoException) => { if (e.code === 'EPIPE') process.exit(0) })
  let buffer = ''
  const send = (m: Record<string, unknown>) => { process.stdout.write(JSON.stringify(m) + '\n') }
  const handle = async (msg: Record<string, unknown>): Promise<void> => {
    const id = msg.id
    const method = String(msg.method ?? '')
    const params = (msg.params ?? {}) as Record<string, unknown>
    if (method === 'initialize') {
      initialized = true
      send({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'deapth-agent', version: '1.0.0' } } })
      return
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return
    if (method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return }
    if (method === 'tools/list') { send({ jsonrpc: '2.0', id, result: { tools } }); return }
    if (method === 'tools/call') {
      const name = String(params.name ?? ''); const args = (params.arguments ?? {}) as Record<string, unknown>
      try {
        if (!initialized) { send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'not initialized' }] } }); return }
        const text = await callTool(name, args)
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } })
      } catch (e) {
        send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: String((e as Error)?.message ?? e) }] } })
      }
      return
    }
    if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } })
  }
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk
    let idx: number
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim(); buffer = buffer.slice(idx + 1)
      if (!line) continue
      try { const msg = JSON.parse(line) as Record<string, unknown>; void handle(msg) } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) }
    }
  })
  process.stdin.on('end', () => setTimeout(() => process.exit(0), 50))
}

export function register(api: McpApi): void {
  api.registerCliCommand({
    name: 'mcp-serve', description: 'Run Deapth Agent as a stdio MCP server (read-only conversation tools).', usage: 'deapth mcp-serve [--tools]',
    run: async (args) => { await runMcpServer(args); return 0 },
  })
}
