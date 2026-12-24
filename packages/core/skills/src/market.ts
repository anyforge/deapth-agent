/**
 * Skill marketplace (remote source adapters + safe-install foundation): SkillHub / ModelScope / ClawHub / QwenPaw / skills.sh.
 * No self-hosted repo dependency: search/detail/download are unified behind a local Provider interface; install only writes files, never executes skill content.
 */
import { unzipSync } from 'fflate'
import { createHash } from 'node:crypto'

export interface MarketProviderConfig {
  enabled?: boolean
  baseUrl?: string
  tokenEnv?: string
  /** Protocol type a custom source uses (skillhub/modelscope/clawhub/qwenpaw/skills_sh). */
  type?: string
  /** Display name. */
  name?: string
}
export interface SkillMarketConfig {
  enabled?: boolean
  timeoutMs?: number
  cacheTtlSeconds?: number
  maxResults?: number
  providers?: Record<string, MarketProviderConfig>
  install?: {
    maxPackageBytes?: number
    maxUncompressedBytes?: number
    maxFiles?: number
    allowScripts?: boolean
  }
}

export interface MarketSkill {
  source: string
  id: string
  name: string
  description: string
  owner?: string
  version?: string
  downloads?: number
  category?: string
  tags?: string[]
  url?: string
  verified?: boolean
  installed?: boolean
}

export interface MarketFile {
  path: string
  data: Uint8Array
}

export interface MarketPackage {
  files: MarketFile[]
  version?: string
}

export interface MarketDetail extends MarketSkill {
  skillMd?: string
  files?: string[]
  latestVersion?: string
  audit?: Record<string, unknown>
}

export interface MarketLimits {
  timeoutMs: number
  maxPackageBytes: number
  maxUncompressedBytes: number
  maxFiles: number
}

export const DEFAULT_MARKET_LIMITS: MarketLimits = {
  timeoutMs: 15000,
  maxPackageBytes: 10 * 1024 * 1024,
  maxUncompressedBytes: 30 * 1024 * 1024,
  maxFiles: 200,
}

export function resolveMarketLimits(cfg: SkillMarketConfig = {}): MarketLimits {
  const ic = cfg.install ?? {}
  return {
    timeoutMs: Math.max(1000, Math.min(120000, Number(cfg.timeoutMs ?? DEFAULT_MARKET_LIMITS.timeoutMs))),
    maxPackageBytes: Math.max(1024, Math.min(200 * 1024 * 1024, Number(ic.maxPackageBytes ?? DEFAULT_MARKET_LIMITS.maxPackageBytes))),
    maxUncompressedBytes: Math.max(1024, Math.min(500 * 1024 * 1024, Number(ic.maxUncompressedBytes ?? DEFAULT_MARKET_LIMITS.maxUncompressedBytes))),
    maxFiles: Math.max(1, Math.min(5000, Number(ic.maxFiles ?? DEFAULT_MARKET_LIMITS.maxFiles))),
  }
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  return res
}

export async function fetchJson<T = unknown>(url: string, timeoutMs: number, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetchWithTimeout(url, { headers: { accept: 'application/json', 'user-agent': 'deapth-agent', ...headers } }, timeoutMs)
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}: ${text.slice(0, 180)}`)
  try { return JSON.parse(text) as T } catch { throw new Error(`invalid JSON from ${new URL(url).host}`) }
}

export async function fetchText(url: string, timeoutMs: number, headers: Record<string, string> = {}): Promise<string> {
  const res = await fetchWithTimeout(url, { headers: { 'user-agent': 'deapth-agent', ...headers } }, timeoutMs)
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}: ${text.slice(0, 180)}`)
  return text
}

export async function fetchBuffer(url: string, timeoutMs: number, maxBytes: number, headers: Record<string, string> = {}): Promise<Buffer> {
  const res = await fetchWithTimeout(url, { headers: { 'user-agent': 'deapth-agent', ...headers } }, timeoutMs)
  if (!res.ok) {
    const txt = await res.text().catch(() => '')
    throw new Error(`HTTP ${res.status} from ${new URL(url).host}: ${txt.slice(0, 180)}`)
  }
  const ct = res.headers.get('content-type') ?? ''
  if (ct.includes('application/json')) {
    const txt = await res.text()
    throw new Error(`expected package but got JSON from ${new URL(url).host}: ${txt.slice(0, 180)}`)
  }
  const len = Number(res.headers.get('content-length') ?? 0)
  if (len > maxBytes) throw new Error(`package too large: ${len} bytes > limit ${maxBytes}`)
  if (!res.body) return Buffer.from(await res.arrayBuffer())
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) { try { await reader.cancel() } catch { /* ignore */ } throw new Error(`package too large: > ${maxBytes} bytes`) }
      chunks.push(value)
    }
  } finally { try { reader.releaseLock() } catch { /* ignore */ } }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)))
}

/** Safe zip extraction: first parse the central directory to validate paths/symlinks/encryption/declared size and file count, then extract and re-check the actual size. */
export function safeUnzip(zip: Uint8Array, limits: MarketLimits): MarketFile[] {
  const buf = Buffer.from(zip)
  // find the EOCD (End of Central Directory)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('unsafe zip package: EOCD not found')
  const entries = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (entries === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) throw new Error('unsafe zip package: ZIP64 not supported')
  if (entries > limits.maxFiles * 2) throw new Error(`unsafe zip package: too many files (> ${limits.maxFiles})`)
  if (cdOffset + cdSize > buf.length) throw new Error('unsafe zip package: invalid central directory')
  let p = cdOffset
  let declared = 0
  let fileCount = 0
  const allowed = new Set<string>()
  for (let i = 0; i < entries; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('unsafe zip package: bad central directory entry')
    const flags = buf.readUInt16LE(p + 8)
    if (flags & 0x1) throw new Error('unsafe zip package: encrypted entry not allowed')
    const uncompressed = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const extAttrs = buf.readUInt32LE(p + 38)
    const mode = (extAttrs >>> 16) & 0xffff
    const nameBuf = buf.subarray(p + 46, p + 46 + nameLen)
    const rawName = nameBuf.toString('utf8').replace(/\\/g, '/')
    p += 46 + nameLen + extraLen + commentLen
    if (rawName.endsWith('/')) continue
    if (!rawName || rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName) || rawName.includes('\u0000')) throw new Error(`unsafe zip package: absolute/invalid path: ${rawName}`)
    if (rawName.split('/').some((seg) => seg === '..' || seg === '')) throw new Error(`unsafe zip package: path traversal: ${rawName}`)
    if ((mode & 0o170000) === 0o120000) throw new Error(`unsafe zip package: symlink not allowed: ${rawName}`)
    if ((mode & 0o170000) !== 0 && (mode & 0o170000) !== 0o100000) throw new Error(`unsafe zip package: non-regular file not allowed: ${rawName}`)
    if (++fileCount > limits.maxFiles) throw new Error(`unsafe zip package: too many files (> ${limits.maxFiles})`)
    declared += uncompressed
    if (declared > limits.maxUncompressedBytes) throw new Error(`unsafe zip package: uncompressed size too large (> ${limits.maxUncompressedBytes})`)
    allowed.add(rawName)
  }
  let out: Record<string, Uint8Array>
  try {
    out = unzipSync(zip, { filter: (file) => {
      const name = String(file.name ?? '').replace(/\\/g, '/')
      if (!name || name.endsWith('/')) return false
      if (!allowed.has(name)) return false
      return true
    } })
  } catch (e) {
    throw new Error(`invalid zip package: ${e instanceof Error ? e.message : String(e)}`)
  }
  const files: MarketFile[] = []
  let actual = 0
  for (const [path, data] of Object.entries(out)) {
    actual += data.byteLength
    if (actual > limits.maxUncompressedBytes) throw new Error(`unsafe zip package: uncompressed size too large (> ${limits.maxUncompressedBytes})`)
    files.push({ path: path.replace(/\\/g, '/'), data: data as Uint8Array })
  }
  if (!files.length) throw new Error('package contains no files')
  return files
}

export function sha256Bytes(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

export function parseSkillFrontmatter(content: string): { name?: string; description?: string } | null {
  const text = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!text.startsWith('---\n')) return null
  const end = text.indexOf('\n---\n', 3)
  if (end < 0) return null
  const lines = text.slice(4, end).split('\n')
  const data: Record<string, string> = {}
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (/^\s/.test(line)) continue
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    let val = line.slice(idx + 1).trim()
    if (/^[>|][+-]?$/.test(val)) {
      const fold = val.startsWith('>')
      const parts: string[] = []
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]!) || lines[i + 1]!.trim() === '')) { i += 1; parts.push(lines[i]!.trim()) }
      val = fold ? parts.filter(Boolean).join(' ') : parts.join('\n')
    }
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) val = val.slice(1, -1)
    data[key] = val
  }
  return { ...(data.name ? { name: data.name } : {}), ...(data.description ? { description: data.description } : {}) }
}

export function findSkillMd(files: readonly MarketFile[]): MarketFile | undefined {
  return files.filter((f) => /(^|\/)SKILL\.md$/i.test(f.path)).sort((a, b) => a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path))[0]
}

interface RawSkill { [k: string]: unknown }
const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v))
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

export interface MarketProvider {
  id: string
  baseUrl: string
  capabilities: { search: boolean; detail: boolean; install: boolean }
  search(query: string, limit: number): Promise<MarketSkill[]>
  detail(id: string): Promise<MarketDetail>
  download(id: string, version?: string): Promise<MarketPackage>
}

export function buildProviders(cfg: SkillMarketConfig, limits: MarketLimits): Record<string, MarketProvider> {
  const timeout = limits.timeoutMs
  const pcfg = cfg.providers ?? {}
  const baseOf = (id: string, def: string): string => (pcfg[id]?.baseUrl?.trim() || def).replace(/\/+$/, '')
  const zipPkg = (buf: Buffer, version?: string): MarketPackage => ({ files: safeUnzip(new Uint8Array(buf), limits), ...(version ? { version } : {}) })

  const skillhub: MarketProvider = {
    id: 'skillhub', baseUrl: baseOf('skillhub', 'https://api.skillhub.cn'), capabilities: { search: true, detail: true, install: true },
    async search(query, limit) {
      const url = `${this.baseUrl}/api/skills?keyword=${encodeURIComponent(query)}&pageSize=${limit}&sortBy=downloads&order=desc`
      const d = await fetchJson<{ code?: number; data?: { skills?: RawSkill[] } }>(url, timeout)
      const rows = d.data?.skills ?? []
      return rows.map((s) => {
        const slug = str(s.slug ?? s.name ?? s.id)
        const sub = Array.isArray(s.subCategories) ? (s.subCategories as Array<{ name?: string }>).map((x) => str(x.name)).filter(Boolean) : []
        return {
          source: 'skillhub', id: slug, name: str(s.name ?? slug), description: str(s.description_zh ?? s.description ?? ''), owner: str(s.ownerName ?? (s.namespace as { displayName?: string } | undefined)?.displayName ?? ''),
          version: str(s.version) || undefined, downloads: num(s.downloads), category: str(s.category) || undefined, tags: sub,
          url: str(s.homepage) || `https://skillhub.cn/skills/${encodeURIComponent(slug)}`, verified: s.verified === true,
        }
      })
    },
    async detail(id) {
      const d = await fetchJson<{ data?: RawSkill }>(`${this.baseUrl}/api/v1/skills/${encodeURIComponent(id)}`, timeout)
      const s = d.data ?? {}
      const lv = (s.latestVersion ?? {}) as { version?: unknown }
      const md = str(s.skillMd ?? s.readme ?? s.readme_content ?? s.ReadMeContent ?? s.content ?? '')
      return {
        source: 'skillhub', id, name: str(s.name ?? s.slug ?? id), description: str(s.description_zh ?? s.description ?? ''), owner: str(s.ownerName ?? (s.namespace as { displayName?: string } | undefined)?.displayName),
        version: str(lv.version ?? s.version) || undefined, downloads: num(s.downloads), category: str(s.category) || undefined,
        url: str(s.homepage) || `https://skillhub.cn/skills/${encodeURIComponent(id)}`,
        ...(md ? { skillMd: md } : {}), ...(Array.isArray(s.files) ? { files: (s.files as unknown[]).map(str) } : {}),
        audit: (s.securityReports ?? s.evaluation) && typeof (s.securityReports ?? s.evaluation) === 'object' ? (s.securityReports ?? s.evaluation) as Record<string, unknown> : undefined,
      }
    },
    async download(id, version) {
      const q = new URLSearchParams({ slug: id, source: 'deapth', ...(version ? { version } : {}) })
      const buf = await fetchBuffer(`${this.baseUrl}/api/v1/download?${q.toString()}`, timeout, limits.maxPackageBytes)
      return zipPkg(buf, version)
    },
  }

  const modelscope: MarketProvider = {
    id: 'modelscope', baseUrl: baseOf('modelscope', 'https://modelscope.cn'), capabilities: { search: true, detail: true, install: true },
    async search(query, limit) {
      const url = `${this.baseUrl}/openapi/v1/skills?search=${encodeURIComponent(query)}&page_number=1&page_size=${limit}`
      const d = await fetchJson<{ data?: { skills?: RawSkill[] } }>(url, timeout)
      return (d.data?.skills ?? []).map((s) => ({
        source: 'modelscope', id: str(s.id), name: str(s.display_name ?? s.id), description: str(s.description ?? ''), owner: str(s.developer ?? s.owner),
        version: str(s.last_modified) || undefined, downloads: num(s.downloads), category: str(s.category) || undefined,
        tags: Array.isArray(s.tags) ? (s.tags as unknown[]).map(str).filter((x) => !x.startsWith('category:')) : [],
        url: `https://modelscope.cn/skills/${str(s.id)}`,
      }))
    },
    async detail(id) {
      const d = await fetchJson<{ data?: RawSkill }>(`${this.baseUrl}/openapi/v1/skills/${encodeURIComponent(id)}`, timeout)
      const s = d.data ?? {}
      const md = str(s.ReadMeContent ?? s.readme_content ?? s.readme ?? s.skillMd ?? '')
      return {
        source: 'modelscope', id, name: str(s.display_name ?? id), description: str(s.description ?? ''), owner: str(s.developer ?? s.owner),
        version: str(s.last_modified) || undefined, downloads: num(s.downloads), category: str(s.category) || undefined,
        tags: Array.isArray(s.tags) ? (s.tags as unknown[]).map(str).filter((x) => !x.startsWith('category:')) : [],
        url: `https://modelscope.cn/skills/${id}`, ...(md ? { skillMd: md } : {}),
      }
    },
    async download(id, version) {
      const safePath = id.split('/').map((seg) => encodeURIComponent(seg).replace(/%40/g, '@')).join('/')
      const buf = await fetchBuffer(`${this.baseUrl}/skills/${safePath}/archive/zip/master`, timeout, limits.maxPackageBytes)
      return zipPkg(buf, version)
    },
  }

  const splitClaw = (id: string): { owner: string; slug: string } => {
    const clean = id.startsWith('clawhub:') ? id.slice('clawhub:'.length) : id
    const parts = clean.split('/').filter(Boolean)
    return parts.length >= 2 ? { owner: parts[0]!, slug: parts.slice(1).join('/') } : { owner: '', slug: clean }
  }
  const clawhub: MarketProvider = {
    id: 'clawhub', baseUrl: baseOf('clawhub', 'https://clawhub.ai'), capabilities: { search: true, detail: true, install: true },
    async search(query, limit) {
      const d = await fetchJson<{ results?: RawSkill[] }>(`${this.baseUrl}/api/v1/search?q=${encodeURIComponent(query)}&limit=${limit}`, timeout)
      return (d.results ?? []).map((s) => {
        const owner = str(s.ownerHandle ?? (s.owner as { handle?: string } | undefined)?.handle)
        const slug = str(s.slug ?? s.displayName)
        const inst = (s.install ?? {}) as { reference?: string }
        return {
          source: 'clawhub', id: str(inst.reference) || (owner ? `${owner}/${slug}` : slug), name: str(s.displayName ?? slug), description: str(s.summary ?? ''),
          owner, version: str(s.version) || undefined, downloads: num(s.downloads), category: Array.isArray(s.categories) ? str((s.categories as unknown[])[0]) : undefined,
          url: `https://clawhub.ai/${owner}/skills/${slug}`, verified: s.official === true,
        }
      })
    },
    async detail(id) {
      const { owner, slug } = splitClaw(id)
      const q = owner ? `?owner=${encodeURIComponent(owner)}` : ''
      const [d, md] = await Promise.all([
        fetchJson<{ skill?: RawSkill; latestVersion?: { version?: string }; owner?: RawSkill }>(`${this.baseUrl}/api/v1/skills/${encodeURIComponent(slug)}${q}`, timeout).catch(() => ({})),
        fetchText(`${this.baseUrl}/api/v1/skills/${encodeURIComponent(slug)}/file?path=SKILL.md${owner ? `&owner=${encodeURIComponent(owner)}` : ''}`, timeout).catch(() => ''),
      ])
      const dd = d as { skill?: RawSkill; latestVersion?: { version?: string } }
      const sk = dd.skill ?? {}
      return {
        source: 'clawhub', id, name: str(sk.displayName ?? slug), description: str(sk.summary ?? ''), owner,
        version: str(dd.latestVersion?.version) || undefined, url: `https://clawhub.ai/${owner}/skills/${slug}`,
        ...(md ? { skillMd: md } : {}),
      }
    },
    async download(id, version) {
      const { owner, slug } = splitClaw(id)
      const q = new URLSearchParams({ slug, ...(owner ? { owner } : {}), ...(version ? { version } : {}) })
      const buf = await fetchBuffer(`${this.baseUrl}/api/v1/download?${q.toString()}`, timeout, limits.maxPackageBytes)
      return zipPkg(buf, version)
    },
  }

  const qwenpaw: MarketProvider = {
    id: 'qwenpaw', baseUrl: baseOf('qwenpaw', 'https://platform.agentscope.io'), capabilities: { search: true, detail: true, install: true },
    async search(query, limit) {
      const d = await fetchJson<{ data?: { skills?: RawSkill[] } }>(`${this.baseUrl}/openapi/v1/skills?search=${encodeURIComponent(query)}&page_number=1&page_size=${limit}`, timeout)
      return (d.data?.skills ?? []).map((s) => ({
        source: 'qwenpaw', id: str(s.id), name: str(s.display_name ?? s.name ?? s.id), description: str(s.description ?? ''), owner: str(s.developer ?? s.owner),
        version: str(s.version ?? s.last_modified) || undefined, downloads: num(s.downloads), category: str(s.category) || undefined,
        url: `https://platform.agentscope.io/skills/${str(s.id)}`,
      }))
    },
    async detail(id) {
      const d = await fetchJson<{ data?: RawSkill }>(`${this.baseUrl}/openapi/v1/skills/${encodeURIComponent(id)}`, timeout).catch(() => ({}))
      const s = ((d as { data?: RawSkill }).data ?? {}) as RawSkill
      return { source: 'qwenpaw', id, name: str(s.display_name ?? s.name ?? id), description: str(s.description ?? ''), owner: str(s.developer ?? s.owner), version: str(s.version ?? s.last_modified) || undefined, url: `https://platform.agentscope.io/skills/${id}` }
    },
    async download(id, version) {
      const buf = await fetchBuffer(`${this.baseUrl}/openapi/v1/skills/${encodeURIComponent(id)}/archive/zip/${encodeURIComponent(version || 'latest')}`, timeout, limits.maxPackageBytes)
      return zipPkg(buf, version)
    },
  }

  const skillsShHeaders = (): Record<string, string> => {
    const env = pcfg.skills_sh?.tokenEnv || 'VERCEL_OIDC_TOKEN'
    const token = process.env[env]
    if (!token) throw new Error(`skills_sh requires token env ${env} (skills.sh API requires a Vercel OIDC token); alternatively install via github:owner/repo`)
    return { authorization: `Bearer ${token}` }
  }
  const skillssh: MarketProvider = {
    id: 'skills_sh', baseUrl: baseOf('skills_sh', 'https://skills.sh'), capabilities: { search: true, detail: true, install: true },
    async search(query, limit) {
      const d = await fetchJson<{ data?: RawSkill[] }>(`${this.baseUrl}/api/v1/skills/search?q=${encodeURIComponent(query)}&limit=${limit}`, timeout, skillsShHeaders())
      return (d.data ?? []).map((s) => ({ source: 'skills_sh', id: str(s.id), name: str(s.name ?? s.slug), description: str(s.description ?? ''), owner: str(s.source), version: str(s.version) || undefined, downloads: num(s.installs), url: str(s.url) || undefined }))
    },
    async detail(id) {
      const d = await fetchJson<{ files?: Array<{ path?: string; contents?: string }>; version?: string }>(`${this.baseUrl}/api/v1/skills/${id.split('/').map(encodeURIComponent).join('/')}`, timeout, skillsShHeaders())
      const files = d.files ?? []
      const md = files.find((f) => /(^|\/)SKILL\.md$/i.test(String(f.path ?? '')))?.contents ?? ''
      return { source: 'skills_sh', id, name: id.split('/').pop() ?? id, description: '', version: str(d.version) || undefined, url: `https://skills.sh/${id}`, files: files.map((f) => str(f.path)), ...(md ? { skillMd: md } : {}) }
    },
    async download(id) {
      const d = await fetchJson<{ files?: Array<{ path?: string; contents?: string }>; version?: string }>(`${this.baseUrl}/api/v1/skills/${id.split('/').map(encodeURIComponent).join('/')}`, timeout, skillsShHeaders())
      const files = (d.files ?? []).filter((f) => typeof f.path === 'string' && f.path.trim()).map((f) => ({ path: String(f.path), data: new TextEncoder().encode(String(f.contents ?? '')) }))
      if (!files.length) throw new Error('skills.sh returned no files')
      return { files, ...(d.version ? { version: d.version } : {}) }
    },
  }

  const all: Record<string, MarketProvider> = { skillhub, modelscope, clawhub, qwenpaw, skills_sh: skillssh }
  const defaultOn: Record<string, boolean> = { skillhub: true, modelscope: true, clawhub: true, qwenpaw: false, skills_sh: false }
  const out: Record<string, MarketProvider> = {}
  for (const [id, p] of Object.entries(all)) {
    if ((pcfg[id]?.enabled ?? defaultOn[id]) === true) out[id] = p
  }
  // Custom sources: arbitrary id cloned from a built-in protocol type with its own base URL.
  for (const [id, c] of Object.entries(pcfg)) {
    if (all[id]) continue
    if (c?.enabled !== true) continue
    const tpl = all[String(c.type ?? '').trim()]
    if (!tpl) continue
    const baseUrl = String(c.baseUrl ?? tpl.baseUrl ?? '').trim().replace(/\/+$/, '')
    out[id] = { ...tpl, id, baseUrl, capabilities: tpl.capabilities ? { ...tpl.capabilities } : { search: true, detail: true, install: true } }
  }
  return out
}

/** Group package files by SKILL.md: a root SKILL.md = one skill; otherwise each dir containing a SKILL.md is one skill. */
export function groupSkillPackages(files: readonly MarketFile[]): Array<{ dir: string; files: MarketFile[] }> {
  const clean = files.filter((f) => !/(^|\/)(_manifest|_errors|_export_skill_meta|_source_handoff)\.json$/i.test(f.path))
  const rootMd = clean.find((f) => f.path === 'SKILL.md')
  if (rootMd) return [{ dir: '', files: clean }]
  const mdFiles = clean.filter((f) => /(^|\/)SKILL\.md$/i.test(f.path))
  const groups = new Map<string, MarketFile[]>()
  for (const md of mdFiles) {
    const dir = md.path.slice(0, md.path.length - 'SKILL.md'.length).replace(/\/$/, '')
    const rel = clean.filter((f) => dir === '' || f.path === `${dir}/SKILL.md` || f.path.startsWith(`${dir}/`))
    groups.set(dir, rel)
  }
  return [...groups.entries()].map(([dir, list]) => ({ dir, files: list.map((f) => ({ path: dir ? f.path.slice(dir.length + 1) : f.path, data: f.data })) }))
}
