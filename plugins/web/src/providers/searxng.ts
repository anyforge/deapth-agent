import { env, getJson, type WebApi } from '../shared.ts'
export function register(api: WebApi): void {
  api.registerWebSearchProvider({
    name: 'searxng', displayName: 'SearXNG', keyEnv: 'SEARXNG_URL', supportsExtract: () => false, available: () => Boolean(env('SEARXNG_URL')),
    search: async (q, limit, timeoutMs) => {
      const base = env('SEARXNG_URL').replace(/\/+$/, '')
      const j = await getJson(`${base}/search?q=${encodeURIComponent(q)}&format=json`, timeoutMs)
      return (j?.results ?? []).slice(0, limit).map((r: any) => ({ title: String(r.title ?? ''), url: String(r.url ?? ''), description: String(r.content ?? '') }))
    },
  })
}
