/** Official computer-use provider (aligned with DSH computer-use-cua-driver-mcp):
 *  - exclusively occupies the core computerUse provider slot (id: cua-driver-mcp)
 *  - connects to the user's installed cua-driver via MCP stdio, discovers upstream tools and exposes them as mcp__cua-driver-mcp__<tool>
 *  - injects computer-use guidance text into the system prompt
 *  - screenshot results keep only text/image references and never write base64 into the session (simplified projection of upstream non-text parts)
 */
import { StdioMcpClient } from '@deapth/mcp'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

interface McpToolLike { name: string; description?: string; inputSchema?: unknown }
interface ApprovalLike { requestToolApproval?: (toolName: string, reason: string, opts?: Record<string, unknown>) => Promise<{ approved?: boolean; message?: string | null }> }
interface Api {
  registerComputerUseProvider(provider: { id: string; tools?: readonly string[] }): () => void
  registerTool(tool: Record<string, unknown>): () => void
  registerSystemPromptSection(section: { id: string; title?: string; content: string; order?: number; maxChars?: number }): () => void
  onDispose(fn: () => void): () => void
  getService?<T = unknown>(name: string): T | undefined
  config?: Record<string, unknown>
}

const PROVIDER_ID = 'cua-driver-mcp'
const TOOL_PREFIX = 'mcp__cua-driver-mcp__'
const GUIDANCE = [
  'Computer use tools operate the host desktop through Cua Driver. Discover the exact app and window, then get a fresh snapshot before acting.',
  'Prefer background delivery. A refusal does not authorize a foreground retry. Verify the requested outcome from fresh state after an action; a delivered click alone does not prove the outcome.',
  'After cancellation, inspect current state before retrying because completed input is not rolled back. Other sessions and applications may change the same desktop.',
].join('\n')

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return p
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    ;(t as unknown as { unref?: () => void }).unref?.()
    p.then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); reject(e) })
  })
}

const IMAGE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }

/** MCP result projection: text/structured content goes into the model text; images are saved to disk as attachments (no base64 written to the session). */
function projectMcpResult(raw: unknown, opts: { artifactDir?: string; workspaceRoot?: string; sessionId?: string; upstreamName: string }): { content: string; images: string[] } {
  if (!raw || typeof raw !== 'object') return { content: typeof raw === 'string' ? raw : JSON.stringify(raw ?? null), images: [] }
  const obj = raw as { content?: Array<Record<string, unknown>>; isError?: boolean; structuredContent?: unknown }
  const parts: string[] = []
  const images: string[] = []
  const baseDir = opts.artifactDir?.trim() || join(process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth'), 'workspace', 'default', 'artifacts')
  const tag = String(opts.sessionId ?? '').replace(/[^A-Za-z0-9]/g, '').slice(-8) || 'sess'
  let imgIndex = 0
  for (const c of Array.isArray(obj.content) ? obj.content : []) {
    if (c.type === 'text' && typeof c.text === 'string') parts.push(c.text)
    else if (c.type === 'image') {
      const mime = String(c.mimeType ?? 'image/png')
      const data = typeof c.data === 'string' ? c.data : ''
      if (data) {
        try {
          const ext = IMAGE_EXT[mime] ?? 'png'
          const dir = join(baseDir, 'cua-screenshots')
          mkdirSync(dir, { recursive: true })
          const base = `cua-${tag}-${Date.now()}-${imgIndex++}`
          let file = join(dir, `${base}.${ext}`)
          for (let n = 2; existsSync(file) && n < 500; n += 1) file = join(dir, `${base}-${n}.${ext}`)
          writeFileSync(file, Buffer.from(data, 'base64'), { flag: 'wx' })
          images.push(file)
          parts.push(`[screenshot attached: ${mime} -> ${file}]`)
        } catch (e) { parts.push(`[image omitted: failed to save attachment (${(e as Error)?.message ?? e})]`) }
      } else parts.push('[image omitted: empty data]')
    }
    else if (c.type === 'resource') parts.push(typeof c.uri === 'string' ? `[resource: ${c.uri}]` : '[resource]')
    else parts.push(JSON.stringify(c))
  }
  if (!parts.length && obj.structuredContent !== undefined) parts.push(JSON.stringify(obj.structuredContent))
  let text = parts.join('\n').trim()
  if (obj.isError) text = `[tool error] ${text || 'cua-driver returned an error'}`
  else if (!text) text = JSON.stringify(raw)
  return { content: text, images }
}

export function register(api: Api): void {
  const cfg = api.config ?? {}
  const command = String((cfg.command as string | undefined) ?? process.env.CUA_DRIVER_CMD ?? 'cua-driver').trim() || 'cua-driver'
  const defaultArgs = process.platform === 'darwin' ? ['mcp', '--direct'] : ['mcp']
  const rawArgs = cfg.args ?? (process.env.CUA_DRIVER_ARGS ? JSON.parse(process.env.CUA_DRIVER_ARGS) : defaultArgs)
  const args = Array.isArray(rawArgs) ? rawArgs.map(String) : defaultArgs
  const toolCallTimeoutMs = Number(cfg.toolCallTimeoutMs ?? 60_000)
  const rcfg = cfg.reconnect as Record<string, unknown> | undefined
  const reconnectEnabled = cfg.reconnect !== false && rcfg?.enabled !== false
  const reconnectMaxRetries = Math.max(0, Math.min(10, Number(rcfg?.maxRetries ?? 1)))
  const reconnectInitialDelayMs = Math.max(0, Number(rcfg?.initialDelayMs ?? 300))
  const reconnectMaxDelayMs = Math.max(reconnectInitialDelayMs, Number(rcfg?.maxDelayMs ?? 5000))

  // 1. Occupy the exclusive provider slot first (if already taken it throws → plugin load fails, no tools/guidance registered)
  const releaseSlot = api.registerComputerUseProvider({ id: PROVIDER_ID, tools: ['mcp__cua-driver-mcp__*', 'computer_use'] })

  // 2. System prompt guidance
  api.registerSystemPromptSection({
    id: 'computer-use-guidance', title: 'Computer Use (Cua Driver)', order: 900, maxChars: 1200,
    content: GUIDANCE,
  })

  let client: StdioMcpClient | null = null
  let disposed = false
  let connecting: Promise<StdioMcpClient> | null = null

  async function connect(): Promise<StdioMcpClient> {
    if (client) return client
    if (connecting) return connecting
    connecting = (async () => {
      const c = new StdioMcpClient(command, args)
      await c.start()
      await withTimeout(c.initialize() as Promise<unknown>, 12_000, 'initialize')
      if (disposed) { try { c.close() } catch { /* ignore */ } ; throw new Error('computer-use provider disposed during connect') }
      client = c
      return c
    })().catch((e) => { connecting = null; throw e })
    return connecting
  }

  api.onDispose(() => {
    disposed = true
    try { client?.close() } catch { /* ignore */ }
    client = null; connecting = null
  })

  // 3. Asynchronously discover and register upstream tools (fixed mcp__cua-driver-mcp__ namespace; upstream tool names have non-[A-Za-z0-9_-] characters sanitized)
  const done = (async () => {
    try {
      const c = await connect()
      if (disposed) return
      const tools = await withTimeout(c.listTools(), 12_000, 'tools/list') as McpToolLike[]
      const approval = api.getService?.<ApprovalLike>('approval')
      for (const t of tools) {
        if (!t?.name) continue
        const upstreamName = t.name
        const safeName = upstreamName.replace(/[^A-Za-z0-9_-]/g, '_')
        const toolName = `${TOOL_PREFIX}${safeName}`
        api.registerTool({
          name: toolName,
          description: String(t.description ?? `Cua Driver tool ${upstreamName}`),
          parameters: (t.inputSchema && typeof t.inputSchema === 'object') ? t.inputSchema : { type: 'object', properties: {} },
          execute: async (toolArgs: Record<string, unknown>, context?: { sessionId?: string; unattended?: boolean; artifactDir?: string; workspaceRoot?: string }) => {
            if (approval?.requestToolApproval) {
              try {
                const verdict = await approval.requestToolApproval(toolName, `computer use: ${upstreamName}`, { sessionKey: String(context?.sessionId ?? ''), ...(context?.unattended ? { unattended: context.unattended } : {}) })
                if (verdict && verdict.approved === false) return `blocked: ${verdict.message ?? 'computer use denied by approval policy'}`
              } catch (e) { return `blocked: approval failed: ${(e as Error)?.message ?? e}` }
            }
            const project = (raw: unknown) => projectMcpResult(raw, { ...(context?.artifactDir ? { artifactDir: context.artifactDir } : {}), ...(context?.workspaceRoot ? { workspaceRoot: context.workspaceRoot } : {}), ...(context?.sessionId ? { sessionId: context.sessionId } : {}), upstreamName })
            const maxAttempts = 1 + (reconnectEnabled ? reconnectMaxRetries : 0)
            let lastErr: unknown
            for (let attempt = 0; attempt < maxAttempts; attempt++) {
              try {
                const cl = await connect()
                const raw = await withTimeout(cl.callTool(upstreamName, toolArgs ?? {}), toolCallTimeoutMs, `cua-driver ${upstreamName}`)
                const projected = project(raw)
                return projected.images.length ? projected : projected.content
              } catch (e) {
                lastErr = e
                if (disposed || attempt >= maxAttempts - 1) break
                try { client?.close() } catch { /* ignore */ }
                client = null; connecting = null
                const delay = Math.min(reconnectMaxDelayMs, reconnectInitialDelayMs * Math.pow(2, attempt))
                if (delay > 0) await new Promise<void>((r) => { const t = setTimeout(r, delay); (t as unknown as { unref?: () => void }).unref?.() })
              }
            }
            throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
          },
        })
      }
    } catch (e) {
      // Activation/discovery failure: release the provider slot (aligned with DSH) without affecting the core
      if (!disposed) { try { releaseSlot() } catch { /* ignore */ } }
      process.stderr.write(`[computer-use] provider '${PROVIDER_ID}' activation failed: ${(e as Error)?.message ?? e}\n`)
    }
  })()
  void done
}
