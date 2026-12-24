import { env, postJson, type WebApi } from '../shared.ts'
export function register(api: WebApi): void {
  const search = async (q: string, limit: number, timeoutMs: number) => {
    const key = env('XAI_API_KEY'); if (!key) throw new Error('XAI_API_KEY is not set')
    const model = env('XAI_SEARCH_MODEL') || 'grok-3-mini'
    const j = await postJson('https://api.x.ai/v1/chat/completions', { model, messages: [{ role: 'user', content: `Search the web for: ${q}. Return JSON array of {title,url,description} (max ${limit}).` }], temperature: 0 }, timeoutMs, { authorization: `Bearer ${key}` })
    const text = String(j?.choices?.[0]?.message?.content ?? '')
    const block = /\{[\s\S]*\}|\[[\s\S]*\]/.exec(text)?.[0]
    if (block) {
      try { const parsed = JSON.parse(block); const rows = Array.isArray(parsed) ? parsed : (parsed.results ?? parsed.web ?? []); if (Array.isArray(rows) && rows.length) return rows.slice(0, limit).map((r: any) => ({ title: String(r.title ?? ''), url: String(r.url ?? ''), description: String(r.description ?? r.snippet ?? '') })) } catch { /* fall through */ }
    }
    const urls = [...text.matchAll(/https?:\/\/[^\s)\]"']+/g)].map((m) => m[0]).slice(0, limit)
    if (urls.length) return urls.map((url) => ({ title: url, url, description: text.slice(0, 300) }))
    throw new Error('xAI web search returned no URLs')
  }
  api.registerWebSearchProvider({
    name: 'xai', displayName: 'xAI Web Search (Grok)', keyEnv: 'XAI_API_KEY', supportsExtract: () => false, available: () => Boolean(env('XAI_API_KEY')),
    search: (q, limit, timeoutMs) => search(q, limit, timeoutMs),
  })

}
