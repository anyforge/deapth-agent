import { UA, strip, type WebApi } from '../shared.ts'
export function register(api: WebApi): void {
  api.registerWebSearchProvider({
    name: 'ddgs', displayName: 'DuckDuckGo', supportsExtract: () => false, available: () => false, isKeylessAvailable: () => true,
    search: async (q, limit, timeoutMs) => {
      const r = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, { headers: { 'user-agent': UA, accept: 'text/html', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' }, signal: AbortSignal.timeout(timeoutMs) })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const html = await r.text()
      const out: Array<{ title: string; url: string; description: string }> = []
      const re = /<a[^>]+class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>)?/g
      let m: RegExpExecArray | null
      while ((m = re.exec(html)) && out.length < limit) {
        let url = strip(m[1]!)
        const uddg = /[?&]uddg=([^&]+)/.exec(url)
        if (uddg) { try { url = decodeURIComponent(uddg[1]!) } catch { /* keep */ } }
        out.push({ title: strip(m[2]!), url, description: m[3] ? strip(m[3]) : '' })
      }
      if (!out.length) throw new Error('ddgs: no results parsed')
      return out
    },
  })
}
