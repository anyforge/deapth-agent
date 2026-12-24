import { env, UA, type WebApi } from '../shared.ts'
function headers(): Record<string, string> {
  const key = env('KEENABLE_API_KEY')
  return { 'user-agent': UA, 'content-type': 'application/json', 'x-keenable-title': 'deapth-agent', ...(key ? { authorization: `Bearer ${key}` } : {}) }
}
export function register(api: WebApi): void {
  const base = 'https://api.keenable.ai'
  api.registerWebSearchProvider({
    name: 'keenable', displayName: 'Keenable', keyEnv: 'KEENABLE_API_KEY', available: () => Boolean(env('KEENABLE_API_KEY')), isKeylessAvailable: () => true,
    search: async (q, limit, timeoutMs) => {
      const r = await fetch(`${base}${env('KEENABLE_API_KEY') ? '/v1/search' : '/v1/search/public'}`, { method: 'POST', headers: headers(), body: JSON.stringify({ query: q, max_results: Math.max(1, Math.min(limit, 20)) }), signal: AbortSignal.timeout(timeoutMs) })
      if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`)
      const j = await r.json() as any
      return (j?.results ?? []).map((r2: any, i: number) => ({ title: String(r2.title ?? ''), url: String(r2.url ?? ''), description: String(r2.snippet ?? r2.description ?? ''), position: i + 1 }))
    },
    extract: async (urls, timeoutMs) => {
      const out = []
      for (const url of urls) {
        try {
          const r = await fetch(`${base}${env('KEENABLE_API_KEY') ? '/v1/fetch' : '/v1/fetch/public'}?url=${encodeURIComponent(url)}`, { headers: headers(), signal: AbortSignal.timeout(timeoutMs) })
          if (!r.ok) { out.push({ url, error: `HTTP ${r.status}`, content: '' }); continue }
          const j = await r.json() as any
          out.push({ url: String(j?.url ?? url), title: String(j?.title ?? ''), content: String(j?.content ?? ''), raw_content: String(j?.content ?? ''), metadata: { sourceURL: url } })
        } catch (e) { out.push({ url, error: String((e as Error)?.message ?? e), content: '' }) }
      }
      return out
    },
  })
}
