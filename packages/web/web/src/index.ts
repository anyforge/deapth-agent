/** `ctx.web`: search/fetch provider layering adapted from a similar implementation's web service. The service itself makes no network requests; throws a structured WebError when no provider is available.
 * A built-in anonymous HTTP fetch provider (http) is included, so web_fetch works out of the box; web_search needs a search provider (with a keyless search fallback). */
import { Context, Service } from '@deapth/cordis'

declare module '@deapth/cordis' { interface Context { web: WebService } }

export type WebErrorCode =
  | 'WEB_PROVIDER_CONFIGURED_MISSING' | 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE' | 'WEB_PROVIDER_UNAVAILABLE' | 'WEB_PROVIDER_AMBIGUOUS'
  | 'WEB_PROVIDER_ERROR' | 'WEB_PROVIDER_CREDENTIAL_MISSING'
  | 'WEB_INVALID_URL' | 'WEB_BLOCKED_URL' | 'WEB_FETCH_TOO_LARGE' | 'WEB_FETCH_TIMEOUT' | 'WEB_REDIRECT_BLOCKED'
  | 'WEB_UNSUPPORTED_CONTENT_TYPE' | 'WEB_ABORTED'

export class WebError extends Error {
  constructor(public readonly code: WebErrorCode, message?: string, public readonly details?: Record<string, unknown>) {
    super(message ? `${code}: ${message}` : code)
    this.name = 'WebError'
  }
}

export interface WebSource { url: string; title?: string; snippet?: string; publishedAt?: string }
export interface WebSearchRequest { query: string; maxResults?: number; timeoutMs?: number; signal?: AbortSignal }
export interface WebSearchResult { content?: string; sources: WebSource[]; truncated?: boolean }
export interface WebReadinessContext { provider?: string; model?: string; sessionId?: string }
export interface WebSearchProvider {
  id: string; title?: string; description?: string
  /** Core keyless fallback provider: auto-selected only when not explicitly pinned and no other search provider is available. */
  fallback?: boolean
  available: () => boolean
  ready?: (ctx?: WebReadinessContext) => boolean
  search: (req: WebSearchRequest) => Promise<WebSearchResult>
}
export interface WebFetchRequest { url: string; maxBodyChars?: number; timeoutMs?: number; signal?: AbortSignal }
export interface WebFetchResult { finalUrl: string; statusCode: number; body: { kind: 'html' | 'text'; content: string }; truncated: boolean; contentType?: string }
export interface WebFetchProvider {
  id: string; title?: string; description?: string
  available: () => boolean
  ready?: (ctx?: WebReadinessContext) => boolean
  fetch: (req: WebFetchRequest) => Promise<WebFetchResult>
}
export interface WebProviderInfo { id: string; title?: string; description?: string; available: boolean }
export interface WebServiceConfig {
  searchProvider?: string
  fetchProvider?: string
  httpFetch?: { maxResponseBytes?: number; maxBodyChars?: number; timeoutMs?: number; maxRedirects?: number; userAgent?: string }
}

function probe(fn: (() => boolean) | undefined, fallback = true): boolean {
  if (!fn) return fallback
  try { return Boolean(fn()) } catch { return false }
}
function envProvider(kind: 'SEARCH' | 'FETCH'): string | undefined {
  return (process.env[`DEAPTH_WEB_${kind}_PROVIDER`] ?? '').trim() || undefined
}

export class WebService extends Service {
  private readonly searchProviders = new Map<string, WebSearchProvider>()
  private readonly fetchProviders = new Map<string, WebFetchProvider>()
  private readonly cfg: WebServiceConfig
  private readonly changeListeners = new Set<() => void>()
  constructor(ctx: Context, config: WebServiceConfig = {}) {
    super(ctx, 'web')
    this.cfg = config ?? {}
    // built-in anonymous HTTP fetch provider (adapted from the similar implementation's web-fetch-http; no extra package install/mount needed)
    this.registerFetchProvider(createHttpFetchProvider(config.httpFetch ?? {}))
    // built-in keyless search fallback (Bing/Baidu/DDG HTML); still usable when no provider/key is configured
    this.registerSearchProvider(createKeylessSearchProvider())
  }

  onProvidersChanged(listener: () => void): () => void {
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }
  private notifyProvidersChanged(): void { for (const l of [...this.changeListeners]) { try { l() } catch { /* observer failure cannot veto */ } } }
  configuredProviders(): { searchProvider?: string; fetchProvider?: string } {
    return {
      ...(this.cfg.searchProvider || envProvider('SEARCH') ? { searchProvider: this.cfg.searchProvider || envProvider('SEARCH') } : {}),
      ...(this.cfg.fetchProvider || envProvider('FETCH') ? { fetchProvider: this.cfg.fetchProvider || envProvider('FETCH') } : {}),
    }
  }
  /** Update the pinned provider at runtime (settings page / RPC calls; persistence is the caller's job writing config.yaml). */
  setConfiguredProvider(kind: 'search' | 'fetch', id: string | null | undefined): void {
    const v = typeof id === 'string' && id.trim() ? id.trim() : undefined
    if (kind === 'search') { if (v) this.cfg.searchProvider = v; else delete this.cfg.searchProvider }
    else { if (v) this.cfg.fetchProvider = v; else delete this.cfg.fetchProvider }
    this.notifyProvidersChanged()
  }
  /** Resolve the provider id currently selected for a kind (structured error on failure). */
  selectedProvider(kind: 'search' | 'fetch'): { id?: string; error?: string; code?: string } {
    try { const p = kind === 'search' ? this.resolveSearch() : this.resolveFetch(); return { id: p.id } } catch (e) { if (e instanceof WebError) return { error: e.message, code: e.code }; return { error: String((e as Error)?.message ?? e) } }
  }

  registerSearchProvider(provider: WebSearchProvider): () => void {
    const id = String(provider?.id ?? '').trim()
    if (!id) throw new Error('web search provider requires an id')
    if (typeof provider.search !== 'function' || typeof provider.available !== 'function') throw new Error(`web search provider '${id}' requires available() and search()`)
    if (this.searchProviders.has(id)) throw new Error(`web search provider '${id}' is already registered`)
    this.searchProviders.set(id, { ...provider, id }); this.notifyProvidersChanged()
    return () => { if (this.searchProviders.get(id) === provider) { this.searchProviders.delete(id); this.notifyProvidersChanged() } }
  }
  registerFetchProvider(provider: WebFetchProvider): () => void {
    const id = String(provider?.id ?? '').trim()
    if (!id) throw new Error('web fetch provider requires an id')
    if (typeof provider.fetch !== 'function' || typeof provider.available !== 'function') throw new Error(`web fetch provider '${id}' requires available() and fetch()`)
    if (this.fetchProviders.has(id)) throw new Error(`web fetch provider '${id}' is already registered`)
    this.fetchProviders.set(id, { ...provider, id }); this.notifyProvidersChanged()
    return () => { if (this.fetchProviders.get(id) === provider) { this.fetchProviders.delete(id); this.notifyProvidersChanged() } }
  }
  listProviders(): { search: WebProviderInfo[]; fetch: WebProviderInfo[] } {
    const map = (p: WebSearchProvider | WebFetchProvider): WebProviderInfo => ({ id: p.id, ...(p.title ? { title: p.title } : {}), ...(p.description ? { description: p.description } : {}), available: probe(p.available) })
    return { search: [...this.searchProviders.values()].map(map), fetch: [...this.fetchProviders.values()].map(map) }
  }

  private select<T extends WebSearchProvider | WebFetchProvider>(kind: 'search' | 'fetch', map: Map<string, T>, configured: string | undefined, errors: Record<string, WebErrorCode>): T {
    const id = (configured ?? '').trim()
    if (id) {
      const p = map.get(id)
      if (!p) throw new WebError(errors.MISSING as WebErrorCode, `configured ${kind} provider '${id}' is not registered`)
      if (!probe(p.available)) throw new WebError(errors.UNAVAILABLE as WebErrorCode, `configured ${kind} provider '${id}' is not available`)
      return p
    }
    const available = [...map.values()].filter((p) => probe(p.available))
    const normal = available.filter((p) => !(p as { fallback?: boolean }).fallback)
    const fallbacks = available.filter((p) => (p as { fallback?: boolean }).fallback)
    if (normal.length === 1) return normal[0]!
    if (normal.length > 1) throw new WebError('WEB_PROVIDER_AMBIGUOUS', `multiple available ${kind} providers: ${normal.map((p) => p.id).join(', ')}; set web.${kind}Provider to pin one`)
    if (fallbacks.length > 0) return fallbacks[0]!
    throw new WebError(errors.NONE as WebErrorCode, `no available ${kind} provider`)
  }
  private resolveSearch(): WebSearchProvider {
    return this.select('search', this.searchProviders, this.cfg.searchProvider || envProvider('SEARCH'), { MISSING: 'WEB_PROVIDER_CONFIGURED_MISSING', UNAVAILABLE: 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE', NONE: 'WEB_PROVIDER_UNAVAILABLE' } as never)
  }
  private resolveFetch(): WebFetchProvider {
    return this.select('fetch', this.fetchProviders, this.cfg.fetchProvider || envProvider('FETCH'), { MISSING: 'WEB_PROVIDER_CONFIGURED_MISSING', UNAVAILABLE: 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE', NONE: 'WEB_PROVIDER_UNAVAILABLE' } as never)
  }
  private readiness(kind: 'search' | 'fetch', ctx?: WebReadinessContext): boolean {
    try {
      const p = kind === 'search' ? this.resolveSearch() : this.resolveFetch()
      // reference implementation: answer true when selection fails (the error is left for the model call); only an explicit provider.ready(ctx)===false withdraws the tool
      if (!p.ready) return true
      try { return Boolean(p.ready(ctx)) } catch { return false }
    } catch { return true }
  }
  searchReady(ctx?: WebReadinessContext): boolean { return this.readiness('search', ctx) }
  fetchReady(ctx?: WebReadinessContext): boolean { return this.readiness('fetch', ctx) }

  async search(req: { queries: string[] | string; maxResults?: number; timeoutMs?: number; signal?: AbortSignal }): Promise<Array<{ query: string; content?: string; sources: WebSource[]; truncated?: boolean }>> {
    const list = (Array.isArray(req.queries) ? req.queries : [req.queries]).map((q) => String(q))
    if (!list.length || list.some((q) => !q.trim())) throw new WebError('WEB_PROVIDER_ERROR', 'queries must contain at least one non-empty query')
    const dedup = [...new Set(list)]
    const maxResults = Math.max(1, Math.trunc(req.maxResults ?? 10))
    const p = this.resolveSearch()
    const run = async (query: string) => {
      try {
        const r = await p.search({ query, maxResults, ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}), ...(req.signal ? { signal: req.signal } : {}) })
        const sources = Array.isArray(r?.sources) ? r.sources.slice(0, maxResults) : []
        return { query, ...(r?.content ? { content: r.content } : {}), sources, ...(r?.truncated || (Array.isArray(r?.sources) && r.sources.length > maxResults) ? { truncated: true } : {}) }
      } catch (e) {
        if (e instanceof WebError) throw e
        throw new WebError('WEB_PROVIDER_ERROR', String((e as Error)?.message ?? e))
      }
    }
    try {
      return await Promise.all(dedup.map(run))
    } catch (e) { throw e }
  }

  async fetch(req: WebFetchRequest): Promise<WebFetchResult> {
    const url = String(req?.url ?? '')
    if (!url) throw new WebError('WEB_INVALID_URL', 'url must be a non-empty string')
    const p = this.resolveFetch()
    try {
      const r = await p.fetch({ ...req, url })
      return { ...r, body: { kind: r.body?.kind === 'html' ? 'html' : 'text', content: String(r.body?.content ?? '') }, truncated: Boolean(r.truncated) }
    } catch (e) {
      if (e instanceof WebError) throw e
      throw new WebError('WEB_PROVIDER_ERROR', String((e as Error)?.message ?? e))
    }
  }
}

const KEYLESS_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) deapth-agent/1.0'
function decodeEntities(s: string): string {
  return s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/gi, "'").replace(/&amp;/g, '&').replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
}
function stripHtml(s: string): string { return decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() }

/** Core keyless search fallback provider (builtin-keyless): Bing HTML → Baidu HTML → DuckDuckGo HTML.
 * No plugin/key dependency; as a fallback it's auto-selected only when no provider is configured and no other provider is available. */
export function createKeylessSearchProvider(): WebSearchProvider {
  const run = async (q: string, limit: number, timeoutMs: number, signal?: AbortSignal): Promise<{ sources: WebSource[]; provider: string }> => {
    const sig = (ms: number) => signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)
    const errors: string[] = []
    const tryBing = async (): Promise<WebSource[]> => {
      const html = await (await fetch(`https://www.bing.com/search?q=${encodeURIComponent(q)}&count=${Math.min(limit * 2, 30)}&setlang=zh-Hans&cc=CN`, { headers: { 'user-agent': KEYLESS_UA, accept: 'text/html', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' }, signal: sig(timeoutMs) })).text()
      const out: WebSource[] = []
      for (const b of html.match(/<li class="b_algo"[\s\S]*?<\/li>/g) ?? []) {
        const a = /<h2[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(b); if (!a) continue
        const url = decodeEntities(a[1]!).trim(); if (!/^https?:\/\//i.test(url)) continue
        const snip = /<p[^>]*>([\s\S]*?)<\/p>/.exec(b)
        out.push({ title: stripHtml(a[2]!), url, snippet: snip ? stripHtml(snip[1]!) : '' })
        if (out.length >= limit) break
      }
      if (!out.length) throw new Error('bing: no results parsed')
      return out
    }
    const tryBaidu = async (): Promise<WebSource[]> => {
      const html = await (await fetch(`https://www.baidu.com/s?wd=${encodeURIComponent(q)}&rn=${Math.min(limit * 2, 20)}`, { headers: { 'user-agent': KEYLESS_UA, accept: 'text/html', 'accept-language': 'zh-CN,zh;q=0.9' }, signal: sig(timeoutMs) })).text()
      const out: WebSource[] = []
      const re = /<h3[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/h3>[\s\S]*?(?:<span[^>]*class="[^"]*content-right[^"]*"[^>]*>([\s\S]*?)<\/span>|<div[^>]*class="[^"]*c-abstract[^"]*"[^>]*>([\s\S]*?)<\/div>)?/g
      let m: RegExpExecArray | null
      while ((m = re.exec(html)) && out.length < limit) {
        const url = decodeEntities(m[1]!).trim(); if (!/^https?:\/\//i.test(url)) continue
        out.push({ title: stripHtml(m[2]!), url, snippet: stripHtml(m[3] ?? m[4] ?? '') })
      }
      if (!out.length) throw new Error('baidu: no results parsed')
      return out
    }
    const tryDdg = async (): Promise<WebSource[]> => {
      const r = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, { headers: { 'user-agent': KEYLESS_UA, accept: 'text/html', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' }, signal: sig(timeoutMs) })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const html = await r.text(); const out: WebSource[] = []
      const re = /<a[^>]+class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>)?/g
      let m: RegExpExecArray | null
      while ((m = re.exec(html)) && out.length < limit) {
        let url = stripHtml(m[1]!)
        const uddg = /[?&]uddg=([^&]+)/.exec(url); if (uddg) { try { url = decodeURIComponent(uddg[1]!) } catch { /* keep */ } }
        if (url.startsWith('//')) url = `https:${url}`
        out.push({ title: stripHtml(m[2]!), url, snippet: m[3] ? stripHtml(m[3]) : '' })
      }
      if (!out.length) throw new Error('duckduckgo: no results parsed')
      return out
    }
    for (const [name, fn] of [['builtin-bing', tryBing] as const, ['builtin-baidu', tryBaidu] as const, ['builtin-ddg', tryDdg] as const]) {
      try { return { sources: await fn(), provider: name } } catch (e) { errors.push(`${name}: ${String((e as Error)?.message ?? e)}`) }
    }
    throw new WebError('WEB_PROVIDER_ERROR', `builtin keyless search failed: ${errors.join('; ')}`)
  }
  return {
    id: 'builtin-keyless', title: 'Builtin keyless search (Bing/Baidu/DDG)', description: 'Core keyless fallback: Bing HTML, Baidu HTML, DuckDuckGo HTML', fallback: true,
    available: () => true, ready: () => true,
    search: async (req) => {
      const limit = Math.max(1, Math.min(100, Math.trunc(req.maxResults ?? 10)))
      const r = await run(req.query, limit, req.timeoutMs ?? 15_000, req.signal)
      return { sources: r.sources.slice(0, limit) }
    },
  }
}

export interface HttpFetchConfig { maxResponseBytes?: number; maxBodyChars?: number; timeoutMs?: number; maxRedirects?: number; userAgent?: string }

/** Built-in anonymous HTTP(S) fetch provider (adapted from the similar implementation's web-fetch-http core constraints). */
export function createHttpFetchProvider(config: HttpFetchConfig = {}): WebFetchProvider {
  const maxResponseBytes = Math.max(1, Number(config.maxResponseBytes ?? 5_000_000))
  const maxBodyChars = Math.max(1, Number(config.maxBodyChars ?? 100_000))
  const timeoutMs = Math.max(1, Number(config.timeoutMs ?? 30_000))
  const maxRedirects = Math.max(0, Math.trunc(Number(config.maxRedirects ?? 5)))
  const userAgent = String(config.userAgent ?? 'deapth-agent/1.0')
  return {
    id: 'http', title: 'HTTP fetch', description: 'Anonymous bounded HTTP(S) fetch (no credentials, same-origin redirects only)',
    available: () => true, ready: () => true,
    fetch: async (req) => {
      let current = String(req.url ?? '').trim()
      if (current.length === 0 || current.length > 2048) throw new WebError('WEB_INVALID_URL', 'URL must be 1-2048 characters')
      let parsed: URL
      try { parsed = new URL(current) } catch { throw new WebError('WEB_INVALID_URL', `invalid URL: ${current}`) }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new WebError('WEB_INVALID_URL', 'only http: and https: URLs are supported')
      if (parsed.username || parsed.password) throw new WebError('WEB_INVALID_URL', 'URLs with embedded credentials are not allowed')
      const origin = parsed.origin
      const timeoutSig = AbortSignal.timeout(timeoutMs)
      const signal = req.signal ? AbortSignal.any([req.signal, timeoutSig]) : timeoutSig
      const timeoutMarker = { hit: false }; timeoutSig.addEventListener('abort', () => { timeoutMarker.hit = true }, { once: true })
      for (let redirects = 0; ; redirects++) {
        let resp: Response
        try {
          resp = await fetch(current, { redirect: 'manual', signal, headers: { 'user-agent': userAgent, accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8' } })
        } catch (e) {
          if (req.signal?.aborted) throw new WebError('WEB_ABORTED', 'fetch aborted')
          if (timeoutMarker.hit) throw new WebError('WEB_FETCH_TIMEOUT', `fetch timed out after ${timeoutMs}ms`)
          throw new WebError('WEB_PROVIDER_ERROR', String((e as Error)?.message ?? e))
        }
        if (resp.status >= 300 && resp.status < 400) {
          const location = resp.headers.get('location')
          if (!location) throw new WebError('WEB_REDIRECT_BLOCKED', `redirect without Location at ${current}`)
          let next: URL
          try { next = new URL(location, current) } catch { throw new WebError('WEB_INVALID_URL', `invalid redirect location: ${location}`) }
          if (redirects >= maxRedirects) throw new WebError('WEB_REDIRECT_BLOCKED', `too many redirects (max ${maxRedirects})`)
          if (next.origin !== origin) throw new WebError('WEB_REDIRECT_BLOCKED', `cross-origin redirect blocked: ${origin} -> ${next.origin}`)
          if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new WebError('WEB_INVALID_URL', 'redirect to unsupported scheme')
          if (next.username || next.password) throw new WebError('WEB_INVALID_URL', 'redirect URL contains credentials')
          current = next.href
          continue
        }
        const ct = (resp.headers.get('content-type') ?? '').toLowerCase()
        const mime = ct.split(';')[0]!.trim()
        const isHtml = mime === 'text/html' || mime === 'application/xhtml+xml'
        const isText = isHtml || mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml' || mime.endsWith('+json') || mime.endsWith('+xml') || mime === ''
        if (!isText) throw new WebError('WEB_UNSUPPORTED_CONTENT_TYPE', `unsupported content type '${mime || 'unknown'}'`)
        let buf: Uint8Array
        try {
          if (resp.body) {
            const reader = resp.body.getReader(); const chunks: Uint8Array[] = []; let total = 0
            while (true) {
              const { value, done } = await reader.read()
              if (done) break
              if (value) { total += value.byteLength; if (total > maxResponseBytes) { try { await reader.cancel() } catch { /* ignore */ } throw new WebError('WEB_FETCH_TOO_LARGE', `response exceeds ${maxResponseBytes} bytes`) } chunks.push(value) }
            }
            buf = new Uint8Array(total); let off = 0; for (const c of chunks) { buf.set(c, off); off += c.byteLength }
          } else buf = new Uint8Array(await resp.arrayBuffer())
        } catch (e) {
          if (e instanceof WebError) throw e
          if (req.signal?.aborted) throw new WebError('WEB_ABORTED', 'fetch aborted')
          if (timeoutMarker.hit) throw new WebError('WEB_FETCH_TIMEOUT', `fetch timed out after ${timeoutMs}ms`)
          throw new WebError('WEB_PROVIDER_ERROR', String((e as Error)?.message ?? e))
        }
        // charset: take the first valid label; malformed concatenations (with comma/whitespace) treated as UTF-8
        let charset = 'utf-8'
        const cm = /charset\s*=\s*([^;]+)/i.exec(ct)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? ''
        if (cm) { if (/[,\s]/.test(cm)) charset = 'utf-8'; else { try { new TextDecoder(cm); charset = cm } catch { charset = 'utf-8' } } }
        let text: string
        try { text = new TextDecoder(charset).decode(buf) } catch { text = new TextDecoder('utf-8').decode(buf) }
        const limit = Math.max(1, Math.min(maxBodyChars, req.maxBodyChars ?? maxBodyChars))
        const truncated = text.length > limit
        return { finalUrl: current, statusCode: resp.status, body: { kind: isHtml ? 'html' : 'text', content: truncated ? text.slice(0, limit) : text }, truncated, contentType: mime || undefined }
      }
    },
  }
}

/** Lightweight HTML → Markdown (GFM tables/headings/lists/links/emphasis; removes script/style/head and hidden elements). */
export function htmlToMarkdown(html: string): string {
  let s = String(html ?? '')
  s = s.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|noscript|template|svg|head)\b[\s\S]*?<\/\1>/gi, '')
  s = s.replace(/<[^>]+(?:hidden|aria-hidden\s*=\s*["']true["'])[^>]*>[\s\S]*?<\/[^>]+>/gi, '')
  // tables
  s = s.replace(/<table\b[\s\S]*?<\/table>/gi, (table) => {
    const rows: string[][] = []
    const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi; let rm: RegExpExecArray | null
    while ((rm = rowRe.exec(table))) {
      const cells: string[] = []; const cellRe = /<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi; let cm: RegExpExecArray | null
      while ((cm = cellRe.exec(rm[1]!))) cells.push(inline(cm[1]!).replace(/\|/g, '\\|'))
      if (cells.length) rows.push(cells)
    }
    if (!rows.length) return ''
    const width = Math.max(...rows.map((r) => r.length))
    const pad = (r: string[]) => [...r, ...Array(width - r.length).fill('')]
    const header = pad(rows[0]!); const sep = header.map(() => '---')
    return '\n\n' + [header, sep, ...rows.slice(1).map(pad)].map((r) => `| ${r.join(' | ')} |`).join('\n') + '\n\n'
  })
  s = s.replace(/<br\s*\/?>/gi, '\n')
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, n, t) => `\n\n${'#'.repeat(Number(n))} ${inline(t).trim()}\n\n`)
  s = s.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, t) => `**${inline(t)}**`)
  s = s.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, t) => `*${inline(t)}*`)
  s = s.replace(/<del\b[^>]*>([\s\S]*?)<\/del>/gi, (_m, t) => `~~${inline(t)}~~`)
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, t) => '`' + String(t).replace(/`/g, '') + '`')
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, t) => `\n\n\`\`\`\n${String(t).replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')}\n\`\`\`\n\n`)
  s = s.replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, t) => { const label = inline(t).trim() || String(href); return `[${label}](${String(href)})` })
  s = s.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, t) => `\n- ${inline(t).trim()}`)
  s = s.replace(/<\/(p|div|section|article|ul|ol|li|blockquote)>/gi, '\n\n')
  s = s.replace(/<(p|div|section|article|ul|ol|blockquote)\b[^>]*>/gi, '\n')
  s = s.replace(/<[^>]+>/g, '')
  return decodeHtmlEntities(s).replace(/\n{3,}/g, '\n\n').trim()
}
function inline(t: string): string {
  return decodeHtmlEntities(String(t).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
}
function decodeHtmlEntities(s: string): string {
  return s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;|&#x27;/gi, "'").replace(/&amp;/g, '&').replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCharCode(parseInt(n, 16)))
}

export default WebService
