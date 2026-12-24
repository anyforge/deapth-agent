import { env, getJson, type WebApi } from '../shared.ts'
export function register(api: WebApi): void {
  api.registerWebSearchProvider({
    name: 'brave-free', displayName: 'Brave Search (Free)', keyEnv: 'BRAVE_SEARCH_API_KEY', supportsExtract: () => false, available: () => Boolean(env('BRAVE_SEARCH_API_KEY')),
    search: async (q, limit, timeoutMs) => {
      const j = await getJson(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=${Math.max(1, Math.min(limit, 20))}`, timeoutMs, { 'x-subscription-token': env('BRAVE_SEARCH_API_KEY'), accept: 'application/json' })
      return (j?.web?.results ?? []).slice(0, limit).map((r: any) => ({ title: String(r.title ?? ''), url: String(r.url ?? ''), description: String(r.description ?? '') }))
    },
  })
}
