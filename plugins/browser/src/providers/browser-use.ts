const env = (k: string) => (process.env[k] ?? '').trim()
export function register(api: { registerBrowserProvider(p: any): () => void }): void {
  api.registerBrowserProvider({
    name: 'browser-use', displayName: 'Browser Use', available: () => Boolean(env('BROWSER_USE_API_KEY')),
    createSession: async () => {
      const key = env('BROWSER_USE_API_KEY'); if (!key) throw new Error('BROWSER_USE_API_KEY is required')
      const base = (env('BROWSER_USE_BASE_URL') || 'https://api.browser-use.com/api/v3').replace(/\/+$/, '')
      const res = await fetch(`${base}/browsers`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Browser-Use-API-Key': key }, body: '{}', signal: AbortSignal.timeout(30_000) })
      const text = await res.text(); if (!res.ok) throw new Error(`Browser Use create session HTTP ${res.status}: ${text.slice(0, 300)}`)
      let data: any = {}; try { data = JSON.parse(text) } catch { /* ignore */ }
      const url = String(data?.cdpUrl ?? data?.connectUrl ?? '')
      if (!data?.id || !url) throw new Error('Browser Use returned no id/cdpUrl')
      return { sessionId: String(data.id), cdpUrl: url }
    },
    closeSession: async (sessionId: string) => { const key = env('BROWSER_USE_API_KEY'); if (!key) return false; const base = (env('BROWSER_USE_BASE_URL') || 'https://api.browser-use.com/api/v3').replace(/\/+$/, ''); try { const r = await fetch(`${base}/browsers/${encodeURIComponent(sessionId)}`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'X-Browser-Use-API-Key': key }, body: JSON.stringify({ action: 'stop' }), signal: AbortSignal.timeout(8000) }); return r.ok } catch { return false } },
    emergencyCleanup: (sessionId: string) => { const key = env('BROWSER_USE_API_KEY'); if (!key) return; const base = (env('BROWSER_USE_BASE_URL') || 'https://api.browser-use.com/api/v3').replace(/\/+$/, ''); void fetch(`${base}/browsers/${encodeURIComponent(sessionId)}`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'X-Browser-Use-API-Key': key }, body: JSON.stringify({ action: 'stop' }) }).catch(() => {}) },
  })
}
