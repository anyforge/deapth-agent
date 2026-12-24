import { env, mcpToolCall, postJson, type WebApi } from '../shared.ts'
const MCP = 'https://search.parallel.ai/mcp'
const SESSION = Math.random().toString(16).slice(2)
export function register(api: WebApi): void {
  const key = () => env('PARALLEL_API_KEY')
  api.registerWebSearchProvider({
    name: 'parallel', displayName: 'Parallel', keyEnv: 'PARALLEL_API_KEY', available: () => Boolean(key()), isKeylessAvailable: () => true,
    search: async (q, limit, timeoutMs) => {
      if (!key()) {
        const text = await mcpToolCall(MCP, 'web_search', { objective: q, search_queries: [q], session_id: SESSION }, timeoutMs)
        const j = JSON.parse(text) as any
        return (j?.results ?? []).slice(0, limit).map((r: any) => ({ title: String(r.title ?? ''), url: String(r.url ?? ''), description: (Array.isArray(r.excerpts) ? r.excerpts.join(' ') : String(r.excerpt ?? '')).slice(0, 400) }))
      }
      const j = await postJson('https://api.parallel.ai/v1beta/search', { objective: q, search_queries: [q], max_results: limit, excerpts: { max_chars_per_result: 400 } }, timeoutMs, { 'x-api-key': key() })
      return (j?.results ?? []).map((r: any) => ({ title: String(r.title ?? ''), url: String(r.url ?? ''), description: String(r.excerpts?.[0]?.excerpt ?? r.excerpt ?? '').slice(0, 400) }))
    },
    extract: async (urls, timeoutMs) => {
      if (!key()) {
        try {
          const text = await mcpToolCall(MCP, 'web_fetch', { urls, objective: 'Full page content', session_id: SESSION }, timeoutMs)
          const j = JSON.parse(text) as any
          const out: Array<{ url: string; title?: string; content?: string; raw_content?: string; metadata?: Record<string, unknown>; error?: string }> = (j?.results ?? []).map((r: any) => ({ url: String(r.url ?? ''), title: String(r.title ?? ''), content: String(r.full_content ?? r.content ?? (Array.isArray(r.excerpts) ? r.excerpts.join('\n\n') : '')), raw_content: String(r.full_content ?? r.content ?? ''), metadata: { sourceURL: String(r.url ?? '') } }))
          const seen = new Set(out.map((x: { url: string }) => x.url))
          for (const e of j?.errors ?? []) out.push({ url: String(e.url ?? ''), content: '', error: `HTTP ${e.http_status_code ?? ''}: ${e.error_type ?? ''}` })
          for (const u of urls) if (!seen.has(u) && !out.some((x: { url: string }) => x.url === u)) out.push({ url: u, content: '', error: 'no content returned' })
          return out
        } catch (e) { return urls.map((url) => ({ url, content: '', error: String((e as Error)?.message ?? e) })) }
      }
      const j = await postJson('https://api.parallel.ai/v1beta/extract', { urls, excerpts: { max_chars_per_result: 4000 } }, timeoutMs, { 'x-api-key': key() })
      return (j?.results ?? []).map((r: any) => ({ url: String(r.url ?? ''), title: String(r.title ?? ''), content: String(r.excerpts?.[0]?.excerpt ?? r.content ?? ''), raw_content: String(r.excerpts?.[0]?.excerpt ?? r.content ?? ''), metadata: { sourceURL: String(r.url ?? '') } }))
    },
  })
}
