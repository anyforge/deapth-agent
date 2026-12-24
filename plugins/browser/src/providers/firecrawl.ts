const env = (k: string) => (process.env[k] ?? '').trim()
async function jsonOrThrow(res: Response, label: string): Promise<any> { const text = await res.text(); if (!res.ok) throw new Error(`${label} HTTP ${res.status}: ${text.slice(0, 300)}`); try { return JSON.parse(text) } catch { return {} } }
export function register(api: { registerBrowserProvider(p: any): () => void }): void {
  api.registerBrowserProvider({
    name: 'firecrawl', displayName: 'Firecrawl', available: () => Boolean(env('FIRECRAWL_API_KEY')),
    createSession: async () => {
      const key = env('FIRECRAWL_API_KEY'); if (!key) throw new Error('FIRECRAWL_API_KEY is required')
      const base = (env('FIRECRAWL_API_URL') || 'https://api.firecrawl.dev').replace(/\/+$/, '')
      const ttl = parseInt(env('FIRECRAWL_BROWSER_TTL') || '300', 10) || 300
      const res = await fetch(`${base}/v2/browser`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ ttl }), signal: AbortSignal.timeout(30_000) })
      const data = await jsonOrThrow(res, 'Firecrawl browser create')
      if (!data?.id || !data?.cdpUrl) throw new Error('Firecrawl browser returned no id/cdpUrl')
      return { sessionId: String(data.id), cdpUrl: String(data.cdpUrl), features: { firecrawl: true } }
    },
    closeSession: async (sessionId: string) => { const key = env('FIRECRAWL_API_KEY'); if (!key) return false; const base = (env('FIRECRAWL_API_URL') || 'https://api.firecrawl.dev').replace(/\/+$/, ''); try { const res = await fetch(`${base}/v2/browser/${encodeURIComponent(sessionId)}`, { method: 'DELETE', headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) }); return res.ok } catch { return false } },
    emergencyCleanup: (sessionId: string) => { const key = env('FIRECRAWL_API_KEY'); if (!key) return; const base = (env('FIRECRAWL_API_URL') || 'https://api.firecrawl.dev').replace(/\/+$/, ''); void fetch(`${base}/v2/browser/${encodeURIComponent(sessionId)}`, { method: 'DELETE', headers: { authorization: `Bearer ${key}` } }).catch(() => {}) },
  })
}
