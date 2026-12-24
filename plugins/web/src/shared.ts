export type SearchHit = { title: string; url: string; description: string; position?: number }
export interface WebProvider {
  name: string; displayName?: string; keyEnv?: string
  available: () => boolean
  isKeylessAvailable?: () => boolean
  supportsSearch?: () => boolean
  supportsExtract?: () => boolean
  search?: (q: string, limit: number, timeoutMs: number) => Promise<SearchHit[]>
  extract?: (urls: string[], timeoutMs: number) => Promise<Array<{ url: string; title?: string; content?: string; raw_content?: string; metadata?: Record<string, unknown>; error?: string }>>
}
export interface WebApi { registerWebSearchProvider(p: WebProvider): () => void; registerTool?(t: Record<string, unknown>): () => void }
export const env = (k: string) => (process.env[k] ?? '').trim()
export const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) deapth-agent/1.0'
export async function getJson(url: string, timeoutMs: number, headers: Record<string, string> = {}): Promise<any> {
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json', ...headers }, signal: AbortSignal.timeout(timeoutMs) })
  if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`)
  return await r.json()
}
export async function postJson(url: string, body: unknown, timeoutMs: number, headers: Record<string, string> = {}): Promise<any> {
  const r = await fetch(url, { method: 'POST', headers: { 'user-agent': UA, 'content-type': 'application/json', accept: 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
  if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`)
  return await r.json()
}
export function strip(s: string): string { return s.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim() }

/** MCP tools/call over HTTP (Exa/Parallel keyless public free-tier endpoints); parse JSON or SSE data: lines. */
export async function mcpToolCall(url: string, tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<string> {
  const payload = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'user-agent': UA }, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs) })
  const body = await r.text()
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${body.slice(0, 300)}`)
  const parse = (line: string): string | null => {
    const t = line.trim(); if (!t.startsWith('{')) return null
    let data: any; try { data = JSON.parse(t) } catch { return null }
    if (data?.error) throw new Error(String(data.error?.message ?? data.error))
    const result = data?.result ?? {}
    if (result?.isError) throw new Error(String(result?.content?.map((c: any) => c?.text ?? '').join(' ') || 'MCP tool call failed'))
    const text = (result?.content ?? []).map((c: any) => c?.text ?? '').find((x: string) => x)
    return text !== undefined ? String(text) : null
  }
  const candidates = body.trim().startsWith('{') ? [body.trim()] : body.split(/\r\n|\r|\n/).filter((l) => l.startsWith('data: ')).map((l) => l.slice(6))
  for (const c of candidates) { try { const t = parse(c); if (t !== null) return t } catch (e) { throw e } }
  throw new Error('MCP returned no text payload')
}
