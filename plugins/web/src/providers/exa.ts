import { env, mcpToolCall, postJson, type WebApi } from '../shared.ts'
const MCP = 'https://mcp.exa.ai/mcp'
function parseExaText(text: string, limit: number) {
  const out: Array<{ title: string; url: string; description: string }> = []
  for (const block of text.split('\n---\n')) {
    let title = '', url = ''; const highlights: string[] = []; let inH = false
    for (const raw of block.split('\n').map((s) => s.trim())) {
      if (raw.startsWith('Title:')) title = raw.slice(6).trim()
      else if (raw.startsWith('URL:')) url = raw.slice(4).trim()
      else if (inH && raw) highlights.push(raw)
      if (['Title:', 'URL:', 'Highlights:', 'Published:', 'Author:'].some((k) => raw.startsWith(k))) inH = raw.startsWith('Highlights:')
    }
    if (url) out.push({ title, url, description: highlights.join(' ') })
    if (out.length >= limit) break
  }
  return out
}
export function register(api: WebApi): void {
  const key = () => env('EXA_API_KEY')
  api.registerWebSearchProvider({
    name: 'exa', displayName: 'Exa', keyEnv: 'EXA_API_KEY', available: () => Boolean(key()), isKeylessAvailable: () => true,
    search: async (q, limit, timeoutMs) => {
      if (!key()) return parseExaText(await mcpToolCall(MCP, 'web_search_exa', { query: q, numResults: Math.max(1, limit) }, timeoutMs), limit)
      const j = await postJson('https://api.exa.ai/search', { query: q, numResults: limit, contents: { text: { maxCharacters: 400 } } }, timeoutMs, { 'x-api-key': key() })
      return (j?.results ?? []).map((r: any) => ({ title: String(r.title ?? ''), url: String(r.url ?? ''), description: String(r.summary ?? r.text ?? '').slice(0, 400) }))
    },
    extract: async (urls, timeoutMs) => {
      if (!key()) {
        const out = []
        for (const url of urls) {
          try { const text = await mcpToolCall(MCP, 'web_fetch_exa', { urls: [url] }, timeoutMs); const title = text.split('\n').map((s: string) => s.trim()).find((s: string) => s.startsWith('# '))?.slice(2) ?? ''; out.push({ url, title, content: text, raw_content: text, metadata: { sourceURL: url } }) }
          catch (e) { out.push({ url, content: '', error: String((e as Error)?.message ?? e) }) }
        }
        return out
      }
      const j = await postJson('https://api.exa.ai/contents', { urls, text: true }, timeoutMs, { 'x-api-key': key() })
      return (j?.results ?? []).map((r: any) => ({ url: String(r.url ?? ''), title: String(r.title ?? ''), content: String(r.text ?? ''), raw_content: String(r.text ?? ''), metadata: { sourceURL: String(r.url ?? '') } }))
    },
  })
}
