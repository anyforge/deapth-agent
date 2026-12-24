import { env, postJson, type WebApi } from '../shared.ts'
export function register(api: WebApi): void {
  api.registerWebSearchProvider({
    name: 'firecrawl', displayName: 'Firecrawl', keyEnv: 'FIRECRAWL_API_KEY', available: () => Boolean(env('FIRECRAWL_API_KEY') || env('FIRECRAWL_API_URL')), isKeylessAvailable: () => true,
    search: async (q, limit, timeoutMs) => {
      const base = (env('FIRECRAWL_API_URL') || 'https://api.firecrawl.dev').replace(/\/+$/, '')
      const j = await postJson(`${base}/v1/search`, { query: q, limit }, timeoutMs, { ...(env('FIRECRAWL_API_KEY') ? { authorization: `Bearer ${env('FIRECRAWL_API_KEY')}` } : {}) })
      return (j?.data ?? []).map((r: any) => ({ title: String(r.title ?? ''), url: String(r.url ?? ''), description: String(r.description ?? r.markdown ?? '').slice(0, 400) }))
    },
    extract: async (urls, timeoutMs) => {
      const base = (env('FIRECRAWL_API_URL') || 'https://api.firecrawl.dev').replace(/\/+$/, '')
      const j = await postJson(`${base}/v1/scrape`, { url: urls[0], formats: ['markdown'] }, timeoutMs, { ...(env('FIRECRAWL_API_KEY') ? { authorization: `Bearer ${env('FIRECRAWL_API_KEY')}` } : {}) })
      return urls.map((u, i) => i === 0 ? { url: u, title: String(j?.data?.metadata?.title ?? ''), content: String(j?.data?.markdown ?? ''), raw_content: String(j?.data?.markdown ?? ''), metadata: { sourceURL: u } } : { url: u, error: 'firecrawl scrape handles one URL per call; call separately', content: '' })
    },
  })
}
