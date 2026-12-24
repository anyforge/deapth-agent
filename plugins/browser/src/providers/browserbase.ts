const env = (k: string) => (process.env[k] ?? '').trim()
export function register(api: { registerBrowserProvider(p: any): () => void }): void {
  api.registerBrowserProvider({
    name: 'browserbase', displayName: 'Browserbase', available: () => Boolean(env('BROWSERBASE_API_KEY') && env('BROWSERBASE_PROJECT_ID')),
    createSession: async () => {
      const key = env('BROWSERBASE_API_KEY'), projectId = env('BROWSERBASE_PROJECT_ID'); if (!key || !projectId) throw new Error('BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID are required')
      const base = (env('BROWSERBASE_BASE_URL') || 'https://api.browserbase.com').replace(/\/+$/, '')
      const payload: Record<string, unknown> = { projectId }
      if ((env('BROWSERBASE_KEEP_ALIVE') || 'true').toLowerCase() !== 'false') payload.keepAlive = true
      if ((env('BROWSERBASE_PROXIES') || 'true').toLowerCase() !== 'false') payload.proxies = true
      let res: Response | null = null; let data: any = {}
      for (const drop of ['keepAlive', 'proxies']) {
        res = await fetch(`${base}/v1/sessions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-bb-api-key': key }, body: JSON.stringify(payload), signal: AbortSignal.timeout(30_000) })
        if (res.status !== 402 || !(drop in payload)) break
        delete payload[drop]
      }
      const text = await (res as Response).text(); if (!(res as Response).ok) throw new Error(`Browserbase create session HTTP ${(res as Response).status}: ${text.slice(0, 300)}`)
      try { data = JSON.parse(text) } catch { data = {} }
      if (!data?.id || !data?.connectUrl) throw new Error('Browserbase returned no id/connectUrl')
      return { sessionId: String(data.id), cdpUrl: String(data.connectUrl) }
    },
    closeSession: async (sessionId: string) => { const key = env('BROWSERBASE_API_KEY'), projectId = env('BROWSERBASE_PROJECT_ID'); if (!key) return false; const base = (env('BROWSERBASE_BASE_URL') || 'https://api.browserbase.com').replace(/\/+$/, ''); try { const r = await fetch(`${base}/v1/sessions/${encodeURIComponent(sessionId)}`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-bb-api-key': key }, body: JSON.stringify({ projectId, status: 'REQUEST_RELEASE' }), signal: AbortSignal.timeout(8000) }); return r.ok } catch { return false } },
    emergencyCleanup: (sessionId: string) => { const key = env('BROWSERBASE_API_KEY'), projectId = env('BROWSERBASE_PROJECT_ID'); if (!key) return; const base = (env('BROWSERBASE_BASE_URL') || 'https://api.browserbase.com').replace(/\/+$/, ''); void fetch(`${base}/v1/sessions/${encodeURIComponent(sessionId)}`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-bb-api-key': key }, body: JSON.stringify({ projectId, status: 'REQUEST_RELEASE' }) }).catch(() => {}) },
  })
}
