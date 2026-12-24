/**
 * Skill directory (`ctx.skills`): `<dir>/[category/]<name>/SKILL.md`, loaded on demand, not resident.
 * Adapted from the Hermes skill system: a skill is a SKILL.md with frontmatter, loaded by trigger words.
 *
 * Enhancements over the initial version (adapted from Hermes `agent/curator.py` + `skill_utils`):
 * - category dirs: skills can live under a `category/` subdirectory; `list()` returns `category/name` qualified names.
 * - search: fuzzy match by name/description (curator.py's prompt says "the agent matches on description, not exact name").
 * - metadata: parse frontmatter `name` / `description` for search and curation.
 */

import { access, appendFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import {
  buildProviders, groupSkillPackages, parseSkillFrontmatter, resolveMarketLimits, sha256Bytes,
  type MarketDetail, type MarketFile, type MarketProvider, type MarketProviderConfig, type MarketSkill, type SkillMarketConfig,
} from './market.ts'
import { Context, Service } from '@deapth/cordis'

/** Replaceable skill-source provider (plugin API registerSkillProvider): list returns skill metadata, load returns the SKILL.md content. */
export interface SkillProvider {
  id: string
  name?: string
  available?: () => boolean
  list: () => SkillMeta[] | Promise<SkillMeta[]>
  load: (name: string) => string | Promise<string>
}

/** Metadata of one skill (`name` is the qualified name: `category/id`, bare `id` at the top level). */
export interface SkillMeta {
  /** Qualified name: `category/id` (bare `id` for top-level skills). */
  name: string
  /** Category subdirectory (`''` at the top level). */
  category: string
  /** Directory basename (without category). */
  id: string
  /** Absolute path of the skill directory. */
  dir: string
  /** frontmatter `description` (default `''`). */
  description: string
  /** frontmatter `name` field (default `''`). */
  frontmatterName: string
}

/** Search hit (with fuzzy score, returned in descending order). */
export interface SkillMatch {
  name: string
  category: string
  id: string
  description: string
  score: number
}

/** Minimal YAML frontmatter extraction: `---\n key: value ... \n---\n body` (same parsing as recall-tools). */
function parseFrontmatter(content: string): { data: Record<string, string>; body: string } | null {
  const text = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!text.startsWith('---\n')) return null
  const end = text.indexOf('\n---\n', 3)
  if (end < 0) return null
  const fm = text.slice(4, end)
  const body = text.slice(end + 5)
  const data: Record<string, string> = {}
  const lines = fm.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (/^\s/.test(line)) continue // indented continuation (already consumed by block scalars)
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    let value = line.slice(idx + 1).trim()
    // YAML block scalar (`description: >` / `description: |`): collect the following indented lines
    if (/^[>|][+-]?$/.test(value)) {
      const fold = value.startsWith('>')
      const parts: string[] = []
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]!) || lines[i + 1]!.trim() === '')) {
        i += 1
        parts.push(lines[i]!.trim())
      }
      value = fold ? parts.filter(Boolean).join(' ') : parts.join('\n')
      data[key] = value
      continue
    }
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1)
    }
    data[key] = value
  }
  return { data, body }
}

async function hasSkill(dir: string): Promise<boolean> {
  try { await access(join(dir, 'SKILL.md')); return true } catch { return false }
}

/** Lowercase tokens: split on non-alphanumerics (`pr-triage-salvage` → `pr`,`triage`,`salvage`). */
function tokenize(s: string): string[] {
  return s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
}

export interface SkillInstallResult {
  name: string
  path: string
  source: string
  id?: string
  version?: string
}
export interface SkillMarketProvenance {
  name: string
  provider: string
  id: string
  version?: string
  url?: string
  installedAt: string
  skillMdHash: string
}

export class SkillsService extends Service {
  private readonly dir: string
  private marketCfg: SkillMarketConfig
  private readonly marketLimits
  private providers: Record<string, MarketProvider>
  private readonly searchCache = new Map<string, { at: number; hits: MarketSkill[] }>()
  private readonly ledgerEnabled: boolean
  private readonly ledgerPath: string
  /** Plugin-registered external skill roots: prefix namespaces them (plugin:<prefix>:<id>). */
  private readonly externalRoots: Array<{ prefix: string; dir: string }> = []
  private readonly localRoots: string[] = []
  private readonly skillProviders = new Map<string, SkillProvider>()

  constructor(ctx: Context, config: { dir: string; market?: SkillMarketConfig; ledgerEnabled?: boolean; ledgerPath?: string }) {
    super(ctx, 'skills')
    this.dir = config.dir
    this.marketCfg = config.market ?? {}
    this.marketLimits = resolveMarketLimits(this.marketCfg)
    this.providers = buildProviders(this.marketCfg, this.marketLimits)
    this.ledgerEnabled = config.ledgerEnabled !== false
    this.ledgerPath = config.ledgerPath ?? join(config.dir, '..', 'states', 'skills-ledger.jsonl')
  }

  /** Market source list (with config switches and capabilities). */
  marketSources(): Array<{ id: string; name?: string; type?: string; builtIn: boolean; enabled: boolean; capabilities: { search: boolean; detail: boolean; install: boolean } | null; baseUrl?: string }> {
    const ids = ['skillhub', 'modelscope', 'clawhub', 'qwenpaw', 'skills_sh']
    const display: Record<string, string> = { skillhub: 'SkillHub', modelscope: 'ModelScope', clawhub: 'ClawHub', qwenpaw: 'QwenPaw (AgentScope)', skills_sh: 'skills.sh' }
    const cfgProviders = (this.marketCfg.providers ?? {}) as Record<string, MarketProviderConfig>
    const baseOf: Record<string, string> = { skillhub: 'https://api.skillhub.cn', modelscope: 'https://modelscope.cn', clawhub: 'https://clawhub.ai', qwenpaw: 'https://platform.agentscope.io', skills_sh: 'https://skills.sh' }
    const out = ids.map((id) => {
      const cfg = cfgProviders[id]
      return {
        id, name: cfg?.name || display[id] || id, type: id, builtIn: true,
        enabled: Boolean(this.providers[id]),
        capabilities: this.providers[id]?.capabilities ?? null,
        baseUrl: this.providers[id]?.baseUrl ?? cfg?.baseUrl ?? baseOf[id],
      }
    })
    for (const [id, cfg] of Object.entries(cfgProviders)) {
      if (ids.includes(id) || !cfg) continue
      out.push({ id, name: cfg.name || id, type: cfg.type || 'skillhub', builtIn: false, enabled: Boolean(this.providers[id]), capabilities: this.providers[id]?.capabilities ?? null, baseUrl: this.providers[id]?.baseUrl ?? cfg.baseUrl ?? '' })
    }
    out.push({ id: 'github', name: 'GitHub', type: 'github', builtIn: true, enabled: true, capabilities: { search: false, detail: false, install: true } } as never)
    return out
  }

  /** Hot-update market source config (called by gateway applyRuntimeConfig). */
  updateMarketConfig(patch: { enabled?: boolean; providers?: Record<string, MarketProviderConfig> }): void {
    const prev = this.marketCfg
    const prevProviders = (prev.providers ?? {}) as Record<string, MarketProviderConfig>
    const nextProviders: Record<string, MarketProviderConfig> = { ...prevProviders }
    for (const [id, c] of Object.entries(patch.providers ?? {})) {
      const cur = nextProviders[id]
      const next: MarketProviderConfig = { ...(cur ?? {}) }
      if (c.enabled !== undefined) next.enabled = c.enabled
      if (c.baseUrl !== undefined) next.baseUrl = c.baseUrl
      if (c.tokenEnv !== undefined) next.tokenEnv = c.tokenEnv
      if (c.type !== undefined) next.type = c.type
      if (c.name !== undefined) next.name = c.name
      nextProviders[id] = next
    }
    this.marketCfg = { ...prev, ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}), providers: nextProviders }
    this.providers = buildProviders(this.marketCfg, this.marketLimits)
  }

  /** Remote market search (network only when sources are explicit; one source's failure doesn't drag down others). */
  async marketSearch(query: string, opts: { sources?: string[]; limit?: number } = {}): Promise<{ hits: MarketSkill[]; errors: Array<{ source: string; error: string }> }> {
    const q = String(query ?? '').trim()
    if (!q) return { hits: [], errors: [] }
    if (this.marketCfg.enabled === false) return { hits: [], errors: [{ source: 'market', error: 'skills.market.enabled=false' }] }
    const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? this.marketCfg.maxResults ?? 20)))
    const requested = (opts.sources?.length ? opts.sources : Object.keys(this.providers)).map((s) => s.trim()).filter(Boolean)
    if (!requested.length) return { hits: [], errors: [{ source: 'market', error: 'no enabled market sources' }] }
    const errors: Array<{ source: string; error: string }> = []
    const all: MarketSkill[] = []
    const installed = new Set((await this.listMeta()).map((m) => m.name))
    const tasks = requested.map(async (src) => {
      if (src === 'github') { errors.push({ source: 'github', error: 'GitHub 不支持关键词搜索，请用 `github:owner/repo[/path]` 或仓库 URL 安装' }); return }
      const p = this.providers[src]
      if (!p) { errors.push({ source: src, error: 'unknown or disabled source' }); return }
      const cacheKey = `${src}:${q.toLowerCase()}:${limit}`
      const ttl = Math.max(0, Number(this.marketCfg.cacheTtlSeconds ?? 300)) * 1000
      const cached = this.searchCache.get(cacheKey)
      try {
        let hits: MarketSkill[]
        if (cached && Date.now() - cached.at < ttl) hits = cached.hits
        else { hits = await p.search(q, limit); this.searchCache.set(cacheKey, { at: Date.now(), hits }) }
        for (const h of hits) all.push({ ...h, installed: installed.has(h.name) || installed.has(h.id) })
      } catch (e) { errors.push({ source: src, error: String((e as Error)?.message ?? e) }) }
    })
    await Promise.all(tasks)
    all.sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0) || a.name.localeCompare(b.name))
    return { hits: all.slice(0, limit * Math.max(1, requested.length)), errors }
  }

  private requireProvider(source: string): MarketProvider {
    const p = this.providers[source]
    if (!p) throw new Error(`market source '${source}' is unknown or disabled`)
    return p
  }

  async marketDetail(source: string, id: string): Promise<MarketDetail> {
    const p = this.requireProvider(source)
    const d = await p.detail(id)
    if (!d.skillMd) {
      try {
        const pkg = await p.download(id)
        const { files } = pkg
        const md = files.find((f) => /(^|\/)SKILL\.md$/i.test(f.path))
        if (md) d.skillMd = new TextDecoder().decode(md.data)
        d.files = files.map((f) => f.path).slice(0, 200)
      } catch { /* detail still usable */ }
    }
    return d
  }

  private sanitizeName(raw: string): string {
    return String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'skill'
  }

  private metaDir(): string { return join(this.dir, '.market-meta') }

  async readProvenance(): Promise<Record<string, SkillMarketProvenance>> {
    const out: Record<string, SkillMarketProvenance> = {}
    try {
      const files = await readdir(this.metaDir())
      for (const f of files) {
        if (!f.endsWith('.json')) continue
        try { const m = JSON.parse(await readFile(join(this.metaDir(), f), 'utf8')) as SkillMarketProvenance; if (m?.name) out[m.name] = m } catch { /* ignore */ }
      }
    } catch { /* none */ }
    return out
  }

  private async writeProvenance(meta: SkillMarketProvenance): Promise<void> {
    await mkdir(this.metaDir(), { recursive: true })
    await writeFile(join(this.metaDir(), `${this.sanitizeName(meta.name)}.json`), JSON.stringify(meta, null, 2) + '\n', 'utf8')
  }

  private async removeProvenance(name: string): Promise<void> {
    try { await rm(join(this.metaDir(), `${this.sanitizeName(name)}.json`), { force: true }) } catch { /* ignore */ }
  }

  private safeRelPath(path: string): string {
    const p = path.replace(/\\/g, '/').replace(/^\.\//, '')
    if (!p || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes('\u0000') || p.split('/').some((x) => x === '..' || x === '')) throw new Error(`unsafe file path in package: ${path}`)
    return p
  }

  /** Install a set of skill files into the skill root (temp-dir write + validation + atomic rename; writes files, never executes). */
  async installSkillFiles(files: readonly MarketFile[], meta: { provider: string; id: string; version?: string; url?: string }, opts: { force?: boolean } = {}): Promise<SkillInstallResult> {
    const groups = groupSkillPackages(files)
    if (!groups.length) throw new Error('skill package has no SKILL.md')
    const selected = opts && (opts as { skillGroup?: { dir: string; files: MarketFile[] } }).skillGroup ? [(opts as { skillGroup: { dir: string; files: MarketFile[] } }).skillGroup] : groups
    if (selected.length !== 1 && !(opts as { allowMultiple?: boolean }).allowMultiple) throw new Error(`package contains ${groups.length} skills; specify --skill <name> or --all`)
    return this.installGroup(selected[0]!, meta, opts)
  }

  private async installGroup(group: { dir: string; files: MarketFile[] }, meta: { provider: string; id: string; version?: string; url?: string }, opts: { force?: boolean }): Promise<SkillInstallResult> {
    const files = group.files.map((f) => ({ ...f, path: this.safeRelPath(f.path) }))
    const md = files.find((f) => f.path === 'SKILL.md')
    if (!md) throw new Error('skill package has no SKILL.md at skill root')
    const text = new TextDecoder().decode(md.data)
    const fm = parseSkillFrontmatter(text)
    if (!fm) throw new Error('SKILL.md must start with YAML frontmatter (---)')
    const dirBase = group.dir ? group.dir.split('/').filter(Boolean).pop() : ''
    const name = this.sanitizeName(fm.name || dirBase || meta.id.split(/[/:]/).filter(Boolean).pop() || 'skill')
    const target = join(this.dir, name)
    let exists = true
    try { await access(target) } catch { exists = false }
    if (exists && !opts.force) throw new Error(`skill '${name}' already installed at ${target} (use --force or uninstall first)`)
    await mkdir(this.dir, { recursive: true })
    const tmp = join(this.dir, `.install-${name}-${process.pid}-${Date.now().toString(36)}`)
    try {
      await rm(tmp, { recursive: true, force: true })
      for (const f of files) {
        const dest = join(tmp, f.path)
        await mkdir(join(dest, '..'), { recursive: true })
        await writeFile(dest, Buffer.from(f.data))
      }
      if (exists) await rm(target, { recursive: true, force: true })
      await rename(tmp, target)
    } catch (e) {
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined)
      throw e
    }
    await this.writeProvenance({ name, provider: meta.provider, id: meta.id, ...(meta.version ? { version: meta.version } : {}), ...(meta.url ? { url: meta.url } : {}), installedAt: new Date().toISOString(), skillMdHash: sha256Bytes(md.data) })
    return { name, path: target, source: meta.provider, id: meta.id, ...(meta.version ? { version: meta.version } : {}) }
  }

  /** Install one or more skill-file groups (multi-skill packages). */
  async installGroups(groups: Array<{ dir: string; files: MarketFile[] }>, meta: { provider: string; id: string; version?: string; url?: string }, opts: { skill?: string; all?: boolean; force?: boolean } = {}): Promise<SkillInstallResult[]> {
    if (!groups.length) throw new Error('skill package has no SKILL.md')
    let chosen = groups
    if (groups.length > 1) {
      if (opts.all) chosen = groups
      else if (opts.skill) {
        const needle = opts.skill.toLowerCase()
        chosen = groups.filter((g) => {
          const md = g.files.find((f) => f.path === 'SKILL.md')
          const fm = md ? parseSkillFrontmatter(new TextDecoder().decode(md.data)) : null
          const dirBase = g.dir.split('/').filter(Boolean).pop() ?? ''
          return g.dir.toLowerCase() === needle || dirBase.toLowerCase() === needle || (fm?.name ?? '').toLowerCase() === needle
        })
        if (!chosen.length) throw new Error(`skill '${opts.skill}' not found in package; available: ${groups.map((g) => g.dir || '(root)').join(', ')}`)
      } else {
        throw new Error(`package contains ${groups.length} skills (${groups.map((g) => g.dir || '(root)').join(', ')}); specify --skill <name> or --all`)
      }
    }
    const out: SkillInstallResult[] = []
    for (const g of chosen) out.push(await this.installGroup(g, meta, opts))
    return out
  }

  /** Install from a local directory (supports multi-skill dirs/repos), used by CLI install and GitHub clone. */
  async installFromDirectory(dir: string, meta: { provider: string; id: string; version?: string; url?: string }, opts: { skill?: string; all?: boolean; force?: boolean } = {}): Promise<SkillInstallResult[]> {
    const files: MarketFile[] = []
    const walk = async (cur: string, prefix: string): Promise<void> => {
      const entries = await readdir(cur, { withFileTypes: true })
      for (const e of entries) {
        if (e.name === '.git' || e.name === 'node_modules' || e.name === '.DS_Store') continue
        const abs = join(cur, e.name)
        const rel = prefix ? `${prefix}/${e.name}` : e.name
        if (e.isDirectory()) await walk(abs, rel)
        else if (e.isFile()) files.push({ path: rel, data: new Uint8Array(await readFile(abs)) })
        if (files.length > this.marketLimits.maxFiles) throw new Error(`too many files in skill directory (> ${this.marketLimits.maxFiles})`)
      }
    }
    await walk(dir, '')
    const groups = groupSkillPackages(files)
    return this.installGroups(groups, meta, opts)
  }

  /** Install from a market source: spec can be `source:id` or paired with opts.source; returns the install result (with version/path). */
  async marketInstall(spec: string, opts: { source?: string; version?: string; skill?: string; all?: boolean; force?: boolean } = {}): Promise<{ installed: SkillInstallResult[]; provider: string; id: string; version?: string }> {
    let source = opts.source?.trim()
    let id = spec.trim()
    const m = /^([a-z_]+):(.+)$/i.exec(id)
    if (m && (m[1] === 'skillhub' || m[1] === 'modelscope' || m[1] === 'clawhub' || m[1] === 'qwenpaw' || m[1] === 'skills_sh')) {
      source ??= m[1]
      id = m[2]!
    }
    if (!source) throw new Error('missing market source: use <source:id> (e.g. skillhub:<slug>, modelscope:@owner/name, clawhub:owner/slug) or --source')
    const p = this.requireProvider(source)
    const d = await p.detail(id).catch(() => null)
    const version = opts.version || d?.version
    const pkg = await p.download(id, version)
    const groups = groupSkillPackages(pkg.files)
    const installed = await this.installGroups(groups, { provider: source, id, ...(pkg.version || version ? { version: pkg.version || version } : {}), ...(d?.url ? { url: d.url } : {}) }, opts)
    return { installed, provider: source, id, ...(pkg.version || version ? { version: pkg.version || version } : {}) }
  }

  /** Update market-installed skills by provenance; refuses by default when the local SKILL.md was modified (force overrides). */
  async marketUpdate(opts: { names?: string[]; all?: boolean; force?: boolean } = {}): Promise<{ updated: SkillInstallResult[]; skipped: Array<{ name: string; reason: string }>; failed: Array<{ name: string; error: string }> }> {
    const metas = await this.readProvenance()
    const names = opts.all ? Object.keys(metas) : (opts.names ?? [])
    const updated: SkillInstallResult[] = []
    const skipped: Array<{ name: string; reason: string }> = []
    const failed: Array<{ name: string; error: string }> = []
    if (!names.length) throw new Error('no skills specified (use a skill name or --all)')
    for (const name of names) {
      const meta = metas[name]
      if (!meta) { skipped.push({ name, reason: 'no market provenance (not installed from a market)' }); continue }
      if (meta.provider === 'local' || meta.provider === 'git' || !this.providers[meta.provider]) { skipped.push({ name, reason: `provider '${meta.provider}' cannot update automatically` }); continue }
      try {
        const localMdPath = join(this.dir, name, 'SKILL.md')
        const localHash = sha256Bytes(new Uint8Array(await readFile(localMdPath)))
        if (!opts.force && localHash !== meta.skillMdHash) { skipped.push({ name, reason: 'SKILL.md modified locally (use --force to overwrite)' }); continue }
        const p = this.requireProvider(meta.provider)
        // updates must fetch the latest version (passing meta.version would re-download the old version, never upgrading)
        const pkg = await p.download(meta.id)
        const groups = groupSkillPackages(pkg.files)
        // update the same name if the package's skill name matches the original install name; otherwise take the first
        const g = groups.find((x) => {
          const md = x.files.find((f) => f.path === 'SKILL.md')
          const fm = md ? parseSkillFrontmatter(new TextDecoder().decode(md.data)) : null
          return this.sanitizeName(fm?.name || x.dir.split('/').filter(Boolean).pop() || '') === name
        }) ?? groups[0]
        if (!g) throw new Error('no SKILL.md in downloaded package')
        const res = await this.installGroup({ dir: g.dir, files: g.files }, { provider: meta.provider, id: meta.id, ...(pkg.version ? { version: pkg.version } : {}), ...(meta.url ? { url: meta.url } : {}) }, { force: true })
        updated.push(res)
      } catch (e) { failed.push({ name, error: String((e as Error)?.message ?? e) }) }
    }
    return { updated, skipped, failed }
  }

  /** Delete a skill's market-source record (called on uninstall). */
  async forgetProvenance(name: string): Promise<void> { await this.removeProvenance(name) }

  /** Register a skill-source provider (list/load; failure/disable doesn't affect local skills or other providers). */
  registerSkillProvider(provider: SkillProvider): () => void {
    const id = String(provider?.id ?? '').trim()
    if (!id) throw new Error('skill provider requires an id')
    if (typeof provider.list !== 'function' || typeof provider.load !== 'function') throw new Error(`skill provider '${id}' requires list() and load(name)`)
    if (this.skillProviders.has(id)) throw new Error(`skill provider '${id}' is already registered`)
    this.skillProviders.set(id, provider)
    return () => { if (this.skillProviders.get(id) === provider) this.skillProviders.delete(id) }
  }
  listSkillProviders(): Array<{ id: string; name?: string }> { return [...this.skillProviders.values()].map((p) => ({ id: p.id, ...(p.name ? { name: p.name } : {}) })) }

  /** Register a plugin external skill-root directory (returns an unregister function). Directory layout `<dir>/<skill>/SKILL.md`. */
  registerExternalRoot(prefix: string, dir: string): () => void {
    const entry = { prefix, dir }
    this.externalRoots.push(entry)
    return () => {
      const i = this.externalRoots.indexOf(entry)
      if (i >= 0) this.externalRoots.splice(i, 1)
    }
  }

  /** Register a trusted project-local skill root (native unprefixed names). */
  registerLocalSkillRoot(dir: string): () => void {
    this.localRoots.push(dir)
    return () => { const i = this.localRoots.indexOf(dir); if (i >= 0) this.localRoots.splice(i, 1) }
  }

  /** Skill root directory (curator locates `.archive/` relative to it). */
  get root(): string {
    return this.dir
  }

  /** List all skill metadata (recurses category subdirs, skipping `.`-prefixed dirs like `.archive`). */
  async listMeta(): Promise<SkillMeta[]> {
    const out: SkillMeta[] = []
    const walk = async (dir: string, category: string): Promise<void> => {
      let entries
      try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if (!e.isDirectory()) continue
        if (e.name.startsWith('.')) continue // .archive / .curator_state etc.
        const sub = join(dir, e.name)
        if (await hasSkill(sub)) {
          out.push(await this.toMeta(sub, category, e.name))
        } else {
          await walk(sub, category ? `${category}/${e.name}` : e.name)
        }
      }
    }
    await walk(this.dir, '')
    // trusted project-local skill roots: native names (category='project')
    for (const root of this.localRoots) {
      let entries: import('node:fs').Dirent[] = []
      try { entries = await readdir(root, { withFileTypes: true }) } catch { continue }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue
        const sub = join(root, e.name)
        if (!(await hasSkill(sub))) continue
        const m = await this.toMeta(sub, 'project', e.name)
        out.push({ ...m, name: e.name, category: 'project', id: e.name })
      }
    }
    // plugin external skills: namespace plugin:<prefix>:<id>
    for (const root of this.externalRoots) {
      let entries: import('node:fs').Dirent[] = []
      try { entries = await readdir(root.dir, { withFileTypes: true }) } catch { continue }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue
        const sub = join(root.dir, e.name)
        if (!(await hasSkill(sub))) continue
        const m = await this.toMeta(sub, '', e.name)
        out.push({ ...m, name: `plugin:${root.prefix}:${e.name}`, category: 'plugin', id: e.name })
      }
    }
    // plugin skill-source providers: namespace provider:<id>:<name>
    for (const prov of this.skillProviders.values()) {
      try {
        if (prov.available && !prov.available()) continue
        const list = await prov.list()
        for (const m of list ?? []) {
          const id = String(m.id ?? m.name ?? '').trim(); if (!id) continue
          out.push({ ...m, name: `provider:${prov.id}:${id}`, category: 'provider', id, frontmatterName: String(m.frontmatterName ?? ''), description: String(m.description ?? ''), dir: '' })
        }
      } catch { /* provider failure never breaks local skills */ }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
  }

  /** List all skill names (including category-qualified), sorted. */
  async list(): Promise<string[]> {
    return (await this.listMeta()).map((m) => m.name)
  }

  /** List all category subdirectory names (sorted, excluding top level). */
  async categories(): Promise<string[]> {
    const set = new Set<string>()
    for (const m of await this.listMeta()) if (m.category) set.add(m.category)
    return [...set].sort()
  }

  /** Resolve a skill: supports `category/name` and bare `name` (per recall-tools `findSkillDir` semantics). */
  async resolve(name: string): Promise<SkillMeta | null> {
    if (!name) return null
    const norm = name.replace(/\\/g, '/')
    const metas = await this.listMeta()
    const exact = metas.find((m) => m.name === norm)
    if (exact) return exact
    const id = basename(norm)
    return metas.find((m) => m.id === id) ?? null
  }

  /** List files under a skill directory (relative paths, SKILL.md first, skipping `.`-prefixed hidden items). */
  async listFiles(name: string, maxFiles = 200): Promise<{ ok: boolean; files: string[]; message?: string }> {
    const meta = await this.resolve(name)
    if (!meta) return { ok: false, files: [], message: `Skill '${name}' not found.` }
    const out: string[] = []
    const walk = async (dir: string, rel: string): Promise<void> => {
      let entries
      try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (e.name.startsWith('.')) continue
        if (out.length >= maxFiles) return
        const relPath = rel ? `${rel}/${e.name}` : e.name
        if (e.isDirectory()) await walk(join(dir, e.name), relPath)
        else out.push(relPath)
      }
    }
    await walk(meta.dir, '')
    out.sort((a, b) => (a === 'SKILL.md' ? -1 : b === 'SKILL.md' ? 1 : a.localeCompare(b)))
    return { ok: true, files: out }
  }

  /** Read a file inside a skill (file_path relative to the skill dir; absolute paths / .. traversal forbidden). Defaults to SKILL.md. */
  async loadFile(name: string, filePath?: string): Promise<{ ok: boolean; content?: string; path?: string; message?: string }> {
    const meta = await this.resolve(name)
    if (!meta) return { ok: false, message: `Skill '${name}' not found.` }
    const p = String(filePath ?? '').trim() || 'SKILL.md'
    if (p.startsWith('/') || p.includes('\\') || p.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
      return { ok: false, message: `Invalid file_path '${filePath}': must be relative inside the skill directory (no '..' or leading '/').` }
    }
    const target = join(meta.dir, p)
    try {
      const content = await readFile(target, 'utf8')
      if (this.ledgerEnabled) { try { await mkdir(dirname(this.ledgerPath), { recursive: true }); await appendFile(this.ledgerPath, JSON.stringify({ ts: Date.now(), skill: meta.name, file: p, chars: content.length }) + '\n', 'utf8') } catch { /* ledger best effort */ } }
      return { ok: true, content, path: target }
    } catch {
      return { ok: false, message: `File '${p}' not found in skill '${name}'. Use list_files (skill_manage action='list_files' or /skills) to see its files.` }
    }
  }

  /** Load a skill's full SKILL.md (empty string = missing/read failure). */
  async load(name: string): Promise<string> {
    const meta = await this.resolve(name)
    if (!meta) return ''
    if (!meta.dir && meta.name.startsWith('provider:')) {
      const rest = meta.name.slice('provider:'.length)
      const idx = rest.indexOf(':')
      const pid = idx >= 0 ? rest.slice(0, idx) : rest
      const prov = this.skillProviders.get(pid)
      if (prov) {
        try { return String((await prov.load(meta.id)) ?? '') } catch { return '' }
      }
    }
    try { return await readFile(join(meta.dir, 'SKILL.md'), 'utf8') } catch { return '' }
  }

  /**
   * Fuzzy match by name/description (curator.py: "the agent matches on description, not exact name").
   * Returns hits sorted by score descending, ties by name lexicographically; capped at `limit`.
   */
  async search(query: string, limit = 10): Promise<SkillMatch[]> {
    const q = query.trim().toLowerCase()
    if (!q) return []
    const qTokens = tokenize(q)
    const metas = await this.listMeta()
    const scored: SkillMatch[] = []
    for (const m of metas) {
      const score = this.scoreSkill(q, qTokens, m)
      if (score > 0) scored.push({ name: m.name, category: m.category, id: m.id, description: m.description, score })
    }
    return scored
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
      .slice(0, Math.max(0, limit))
  }

  /** Read one skill's metadata (including frontmatter). */
  private async toMeta(dir: string, category: string, id: string): Promise<SkillMeta> {
    let description = ''
    let frontmatterName = ''
    try {
      const parsed = parseFrontmatter(await readFile(join(dir, 'SKILL.md'), 'utf8'))
      if (parsed) {
        frontmatterName = parsed.data.name ?? ''
        description = parsed.data.description ?? ''
      }
    } catch {
      // a read failure is treated as no frontmatter
    }
    return { name: category ? `${category}/${id}` : id, category, id, dir, description, frontmatterName }
  }

  /** Deterministic fuzzy scoring: name exact/prefix/contains > description contains > token overlap. */
  private scoreSkill(q: string, qTokens: string[], m: SkillMeta): number {
    const name = m.id.toLowerCase()
    const qualified = m.name.toLowerCase()
    const fmName = m.frontmatterName.toLowerCase()
    const desc = m.description.toLowerCase()
    let score = 0
    if (name === q) score += 100
    else if (qualified === q || fmName === q) score += 90
    else if (name.startsWith(q)) score += 70
    else if (qualified.startsWith(q) || fmName.startsWith(q)) score += 60
    else if (name.includes(q)) score += 55
    else if (qualified.includes(q) || fmName.includes(q)) score += 50
    if (desc.includes(q)) score += 40
    const nameTokens = new Set([...tokenize(name), ...tokenize(qualified), ...tokenize(fmName)])
    const descTokens = new Set(tokenize(desc))
    for (const t of qTokens) {
      if (nameTokens.has(t)) score += 15
      if (descTokens.has(t)) score += 5
    }
    return score
  }
}

export * from './market.ts'
export default SkillsService

declare module '@deapth/cordis' {
  interface Context {
    skills: SkillsService
  }
}
