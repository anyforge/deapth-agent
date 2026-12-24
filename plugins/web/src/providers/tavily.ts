import { env, postJson, type WebApi } from '../shared.ts'
export function register(api: WebApi): void {
  api.registerWebSearchProvider({
    name: 'tavily', displayName: 'Tavily', keyEnv: 'TAVILY_API_KEY', available: () => Boolean(env('TAVILY_API_KEY')),
    search: async (q, limit, timeoutMs) => {
      const j = await postJson(`${(env('TAVILY_BASE_URL') || 'https://api.tavily.com').replace(/\/+$/, '')}/search`, { query: q, max_results: limit, include_images: false, include_raw_content: false }, timeoutMs, { authorization: `Bearer ${env('TAVILY_API_KEY')}` })
      return (j?.results ?? []).map((r: any) => ({ title: String(r.title ?? ''), url: String(r.url ?? ''), description: String(r.content ?? '') }))
    },
    extract: async (urls, timeoutMs) => {
      const j = await postJson(`${(env('TAVILY_BASE_URL') || 'https://api.tavily.com').replace(/\/+$/, '')}/extract`, { urls, include_images: false }, timeoutMs, { authorization: `Bearer ${env('TAVILY_API_KEY')}` })
      return (j?.results ?? []).map((r: any) => ({ url: String(r.url ?? ''), title: String(r.title ?? ''), content: String(r.raw_content ?? r.content ?? ''), raw_content: String(r.raw_content ?? r.content ?? ''), metadata: { sourceURL: String(r.url ?? '') } }))
    },
  })
}
