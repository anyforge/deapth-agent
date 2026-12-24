/** Profile template/distribution: export only exports the skeleton (manifest + persona/config/skills/mcp/cron),
 * stripping channel/gateway/model credentials and memories/sessions/.env; import does manifest version validation, whitelist validation, strip scanning and rollback on failure. */
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

export const PROFILE_TEMPLATE_FORMAT = 'deapth-profile-template'
export const PROFILE_TEMPLATE_VERSION = 1
export const PROFILE_TEMPLATE_MANIFEST = 'deapth-profile.json'

const PROFILE_SKELETON_DIRS = ['sessions', 'index', 'skills', 'memories', 'plugins', 'cron', 'states', 'states/cache', 'states/approvals', 'checkpoints', 'mcp', 'gateway', 'channels', 'logs', 'workspace', 'workspace/default', 'workspace/default/artifacts', 'persona']
const DEFAULT_PERSONA = `# Deapth Persona\n\n## Identity\n- Who I am: name, role, scope, identity boundaries\n\n## Soul\n- Personality, values, tone, decision and collaboration principles\n\n## Rules\n- Behavior rules, safety boundaries, approval/collaboration conventions\n\n## Tools\n- Tool usage habits/constraints (optional)\n`

/** Build out the profile skeleton directories + default persona template (idempotent; rethrows on failure). */
export function createProfileSkeleton(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const d of PROFILE_SKELETON_DIRS) mkdirSync(join(dir, d), { recursive: true, mode: 0o700 })
  const personaFile = join(dir, 'persona', 'persona.md')
  if (!existsSync(personaFile)) writeFileSync(personaFile, DEFAULT_PERSONA, { encoding: 'utf8' })
}

function stripSecretFields(value: unknown, path: string[], keepModelKeys: boolean): unknown {
  if (Array.isArray(value)) return value.map((v) => stripSecretFields(v, path, keepModelKeys))
  if (!value || typeof value !== 'object') return value
  const inModelScope = path[0] === 'model' || path[0] === 'model_providers' || path[0] === 'credential_pool'
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const lower = k.toLowerCase()
    const secretKey = ['api_key', 'api_keys', 'app_secret', 'secret', 'token', 'password', 'access_token', 'refresh_token'].includes(lower)
    if (secretKey && !(keepModelKeys && inModelScope)) continue
    // headers may carry Authorization: the template does not export them
    if (lower === 'headers' && path[0] === 'model_providers') continue
    out[k] = stripSecretFields(v, [...path, k], keepModelKeys)
  }
  return out
}

/** Clean config.yaml: remove channel/gateway/credential shared config and model credentials (keepModelKeys only for clone --with-model-keys). */
export function sanitizeProfileConfigText(raw: string | undefined, opts: { keepModelKeys?: boolean } = {}): string {
  if (!raw || !raw.trim()) return ''
  let obj: unknown
  try { obj = parseYaml(raw) } catch (e) { throw new Error(`PROFILE_CONFIG_INVALID: cannot parse config.yaml: ${(e as Error)?.message ?? e}`) }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return ''
  const plain = JSON.parse(JSON.stringify(obj)) as Record<string, unknown>
  for (const key of ['channels', 'platforms', 'gateway', 'credentials']) delete plain[key]
  if (plain.model && typeof plain.model === 'object') {
    const m = plain.model as Record<string, unknown>
    delete m.shared_credentials_from
    if (!opts.keepModelKeys) { delete m.api_key; delete m.api_keys }
  }
  const cleaned = stripSecretFields(plain, [], opts.keepModelKeys === true) as Record<string, unknown>
  return stringifyYaml(cleaned)
}

/** Validate that the template config.yaml has had channel/model credentials stripped (import rejects unsafe templates as a backstop). */
export function assertTemplateConfigSanitized(raw: string): void {
  if (!raw.trim()) return
  let obj: Record<string, unknown>
  try { obj = (parseYaml(raw) ?? {}) as Record<string, unknown> } catch (e) { throw new Error(`PROFILE_ARCHIVE_INVALID: config.yaml is not valid YAML: ${(e as Error)?.message ?? e}`) }
  if (!obj || typeof obj !== 'object') return
  const bad: string[] = []
  for (const key of ['channels', 'platforms', 'gateway']) if (key in obj && obj[key] && typeof obj[key] === 'object') bad.push(key)
  const findSecrets = (v: unknown, path: string[]): void => {
    if (Array.isArray(v)) { v.forEach((x, i) => findSecrets(x, [...path, String(i)])); return }
    if (!v || typeof v !== 'object') return
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      const lower = k.toLowerCase()
      if (['api_key', 'api_keys', 'app_secret', 'secret', 'token', 'password', 'access_token', 'refresh_token'].includes(lower)) {
        const nonEmpty = typeof val === 'string' ? val.trim().length > 0 : Array.isArray(val) ? val.length > 0 : Boolean(val)
        if (nonEmpty) bad.push(`${[...path, k].join('.')} (credential value)`)
      } else if (path.length < 4) findSecrets(val, [...path, k])
    }
  }
  findSecrets(obj, [])
  if (bad.length) throw new Error(`PROFILE_ARCHIVE_INSECURE: template contains channel/credential material: ${[...new Set(bad)].slice(0, 6).join(', ')}`)
}

const MCP_SECRET_KEYS = new Set(['token', 'secret', 'password', 'api_key', 'apikey', 'access_token', 'refresh_token', 'refreshtoken', 'accesstoken', 'authorization', 'headers', 'cookie', 'cookies'])

function sanitizeMcpValue(v: unknown, key?: string): unknown {
  if (Array.isArray(v)) return v.map((x) => sanitizeMcpValue(x))
  if (!v || typeof v !== 'object') return v
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const lower = k.toLowerCase()
    if (key?.toLowerCase() === 'env') { out[k] = ''; continue }
    if (MCP_SECRET_KEYS.has(lower)) continue
    out[k] = sanitizeMcpValue(val, k)
  }
  return out
}

/** Write the sanitized mcp/servers.json to the target directory (skipped if absent). */
export function sanitizeMcpServersForExport(srcMcpDir: string, dstMcpDir: string): void {
  const src = join(srcMcpDir, 'servers.json')
  if (!existsSync(src)) return
  mkdirSync(dstMcpDir, { recursive: true })
  try {
    const obj = JSON.parse(readFileSync(src, 'utf8'))
    const cleaned = sanitizeMcpValue(obj)
    writeFileSync(join(dstMcpDir, 'servers.json'), JSON.stringify(cleaned, null, 2) + '\n', 'utf8')
  } catch {
    // Bad JSON: export an empty servers.json (don't carry unknown content into the template verbatim)
    writeFileSync(join(dstMcpDir, 'servers.json'), '{}\n', 'utf8')
  }
}

function zipDir(staging: string, archivePath: string): void {
  const outDir = dirname(archivePath)
  mkdirSync(outDir, { recursive: true })
  const tmpZip = `${archivePath}.${process.pid}.${Date.now()}.tmp`
  // does zip append a .zip extension? passing tmpZip without .zip errors? zip accepts any filename; write tmpZip first then rename
  const r = spawnSync('zip', ['-r', '-q', '-X', tmpZip, '.'], { cwd: staging, encoding: 'utf8' })
  if (r.status !== 0 || !existsSync(tmpZip)) {
    try { rmSync(tmpZip, { force: true }) } catch { /* ignore */ }
    throw new Error(`PROFILE_EXPORT_FAILED: zip failed: ${r.stderr?.trim() || r.error?.message || 'zip not available'}`)
  }
  renameSync(tmpZip, archivePath)
}

export interface ExportProfileResult {
  archive: string
  manifest: { format: string; version: number; name: string; exportedAt: string; sourceProfileId: string }
  included: string[]
}

/** Export a profile template zip (skeleton only and sanitized; no .env/sessions/memories/workspace/gateway/workspaces.json). */
export function exportProfileTemplate(opts: { name: string; homeDir: string; outPath: string; sourceProfileId: string }): ExportProfileResult {
  const { name, homeDir, outPath } = opts
  if (!existsSync(homeDir)) throw new Error(`PROFILE_NOT_FOUND: profile '${name}' data dir not found: ${homeDir}`)
  const staging = join(tmpdir(), `deapth-profile-export-${process.pid}-${Date.now().toString(36)}`)
  const included: string[] = []
  try {
    mkdirSync(staging, { recursive: true })
    const manifest = { format: PROFILE_TEMPLATE_FORMAT, version: PROFILE_TEMPLATE_VERSION, name, exportedAt: new Date().toISOString(), sourceProfileId: opts.sourceProfileId }
    writeFileSync(join(staging, PROFILE_TEMPLATE_MANIFEST), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    included.push(PROFILE_TEMPLATE_MANIFEST)

    const cfgFile = join(homeDir, 'config.yaml')
    if (existsSync(cfgFile)) {
      writeFileSync(join(staging, 'config.yaml'), sanitizeProfileConfigText(readFileSync(cfgFile, 'utf8')), 'utf8')
      included.push('config.yaml')
    }
    const descFile = join(homeDir, '.profile-description')
    if (existsSync(descFile)) { cpSync(descFile, join(staging, '.profile-description')); included.push('.profile-description') }
    const personaDir = join(homeDir, 'persona')
    if (existsSync(personaDir)) { cpSync(personaDir, join(staging, 'persona'), { recursive: true }); included.push('persona/') }
    const skillsDir = join(homeDir, 'skills')
    if (existsSync(skillsDir)) { cpSync(skillsDir, join(staging, 'skills'), { recursive: true }); included.push('skills/') }
    const mcpDir = join(homeDir, 'mcp')
    if (existsSync(mcpDir)) { sanitizeMcpServersForExport(mcpDir, join(staging, 'mcp')); included.push('mcp/') }
    const cronFile = join(homeDir, 'cron', 'jobs.json')
    if (existsSync(cronFile)) { mkdirSync(join(staging, 'cron'), { recursive: true }); cpSync(cronFile, join(staging, 'cron', 'jobs.json')); included.push('cron/jobs.json') }
    zipDir(staging, resolve(outPath))
    return { archive: resolve(outPath), manifest, included }
  } finally {
    try { rmSync(staging, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

const ALLOWED_ARCHIVE_FILES = new Set([PROFILE_TEMPLATE_MANIFEST, 'config.yaml', '.profile-description', 'cron/jobs.json', 'mcp/servers.json'])
const ALLOWED_ARCHIVE_PREFIXES = ['persona/', 'skills/']

function normalizeArchiveEntry(name: string): string {
  return name.replace(/\\/g, '/').replace(/^\.\//, '')
}

/** Archive whitelist validation (only template files allowed; path traversal / other directories rejected → implementing the strip list guarantee). */
export function validateTemplateArchiveEntries(entries: string[]): string[] {
  const normalized = entries.map(normalizeArchiveEntry).filter(Boolean)
  const bad: string[] = []
  for (const raw of normalized) {
    if (raw.startsWith('/') || raw.includes('\0')) { bad.push(raw); continue }
    const segs = raw.replace(/\/+$/, '').split('/')
    if (segs.some((s) => s === '..' || s === '.' || s === '')) { bad.push(raw); continue }
    const path = raw.replace(/\/+$/, '')
    if (raw.endsWith('/')) {
      const isAllowedDir = ALLOWED_ARCHIVE_PREFIXES.some((p) => `${path}/`.startsWith(p) || p === `${path}/`)
        || [...ALLOWED_ARCHIVE_FILES].some((f) => f.startsWith(`${path}/`))
      if (isAllowedDir) continue
      bad.push(raw); continue
    }
    if (ALLOWED_ARCHIVE_FILES.has(path)) continue
    if (ALLOWED_ARCHIVE_PREFIXES.some((p) => path.startsWith(p))) continue
    bad.push(raw)
  }
  if (bad.length) throw new Error(`PROFILE_ARCHIVE_FORBIDDEN: archive contains disallowed entries (expected skeleton only): ${[...new Set(bad)].slice(0, 8).join(', ')}`)
  return normalized
}

function listArchiveEntries(archive: string): string[] {
  const r = spawnSync('unzip', ['-Z1', archive], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`PROFILE_ARCHIVE_INVALID: cannot read archive: ${r.stderr?.trim() || r.error?.message || 'unzip not available'}`)
  return String(r.stdout ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
}

export interface ImportProfileResult {
  name: string
  dir: string
  manifest: { format: string; version: number; name?: string; exportedAt?: string }
  imported: string[]
}

/** Import a profile template zip: manifest version validation → whitelist → strip scan → build skeleton and copy → rollback on failure. */
export function importProfileTemplate(opts: { name: string; archive: string; dstDir: string }): ImportProfileResult {
  const { name, archive, dstDir } = opts
  if (!existsSync(archive)) throw new Error(`PROFILE_ARCHIVE_NOT_FOUND: archive not found: ${archive}`)
  if (existsSync(dstDir)) throw new Error(`PROFILE_EXISTS: profile '${name}' already exists`)
  const entries = listArchiveEntries(archive)
  validateTemplateArchiveEntries(entries)

  const tmp = join(tmpdir(), `deapth-profile-import-${process.pid}-${Date.now().toString(36)}`)
  let created = false
  try {
    mkdirSync(tmp, { recursive: true })
    const r = spawnSync('unzip', ['-o', '-q', archive, '-d', tmp], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`PROFILE_ARCHIVE_INVALID: unzip failed: ${r.stderr?.trim() || r.error?.message || 'unzip not available'}`)
    // Don't follow/copy symlinks (prevents escaping the boundary)
    for (const e of entries) {
      if (e.endsWith('/')) continue
      const p = join(tmp, e)
      if (!existsSync(p)) continue
      const st = lstatSync(p)
      if (st.isSymbolicLink()) throw new Error(`PROFILE_ARCHIVE_FORBIDDEN: archive contains symlink: ${e}`)
      const real = realpathSync(p)
      const rootReal = realpathSync(tmp)
      if (real !== rootReal && !real.startsWith(rootReal + sep)) throw new Error(`PROFILE_ARCHIVE_FORBIDDEN: archive entry escapes extraction dir: ${e}`)
    }
    const manifestPath = join(tmp, PROFILE_TEMPLATE_MANIFEST)
    if (!existsSync(manifestPath)) throw new Error(`PROFILE_ARCHIVE_INVALID: missing ${PROFILE_TEMPLATE_MANIFEST} (not an deapth profile template)`)
    let manifest: { format?: unknown; version?: unknown; name?: string; exportedAt?: string }
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as typeof manifest } catch { throw new Error('PROFILE_ARCHIVE_INVALID: manifest is not valid JSON') }
    if (manifest.format !== PROFILE_TEMPLATE_FORMAT) throw new Error(`PROFILE_ARCHIVE_INVALID: unsupported format '${String(manifest.format)}' (expected ${PROFILE_TEMPLATE_FORMAT})`)
    if (manifest.version !== PROFILE_TEMPLATE_VERSION) throw new Error(`PROFILE_ARCHIVE_VERSION_UNSUPPORTED: version ${String(manifest.version)} (supported: ${PROFILE_TEMPLATE_VERSION})`)
    const cfgPath = join(tmp, 'config.yaml')
    if (existsSync(cfgPath)) assertTemplateConfigSanitized(readFileSync(cfgPath, 'utf8'))

    createProfileSkeleton(dstDir)
    created = true
    const imported: string[] = []
    const copyIf = (rel: string, isDir = false): void => {
      const src = join(tmp, rel)
      if (!existsSync(src)) return
      const dst = join(dstDir, rel)
      mkdirSync(dirname(dst), { recursive: true })
      cpSync(src, dst, { recursive: isDir })
      imported.push(rel)
    }
    copyIf('config.yaml')
    copyIf('.profile-description')
    copyIf('persona', true)
    copyIf('skills', true)
    copyIf('cron/jobs.json')
    copyIf('mcp/servers.json')
    if (!existsSync(join(dstDir, 'persona', 'persona.md'))) writeFileSync(join(dstDir, 'persona', 'persona.md'), DEFAULT_PERSONA, 'utf8')
    return { name, dir: dstDir, manifest: { format: String(manifest.format), version: Number(manifest.version), ...(typeof manifest.name === 'string' ? { name: manifest.name } : {}), ...(typeof manifest.exportedAt === 'string' ? { exportedAt: manifest.exportedAt } : {}) }, imported }
  } catch (e) {
    if (created) { try { rmSync(dstDir, { recursive: true, force: true }) } catch { /* ignore */ } }
    throw e
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

/** Recursively collect a directory tree (for import/diagnostics). */
export function listFilesRecursive(dir: string): string[] {
  const out: string[] = []
  if (!existsSync(dir)) return out
  const walk = (d: string): void => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name)
      if (ent.isDirectory()) walk(p)
      else if (ent.isFile()) out.push(relative(dir, p).split(sep).join('/'))
    }
  }
  try { if (statSync(dir).isDirectory()) walk(dir) } catch { /* ignore */ }
  return out
}
