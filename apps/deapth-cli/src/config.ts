/** `deapth config get/set`: read/write `~/.deapth/config.yaml` (`DEAPTH_HOME` can override, following app-boot home.ts). */

import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, stringify, parseDocument, isMap } from 'yaml'
import { renderBuiltinThemeFile, THEME_PRESET_IDS } from '@deapth/shared/theme-config'
import { withFileLock } from '@deapth/shared/file-lock'
import { resolveProfileBase, resolveProfileHome, readActiveProfile, writeActiveProfile, normalizeConfigShape, toCanonicalConfig, CONFIG_VERSION } from '@deapth/app-boot'

/** Profile base directory: default `~/.deapth`; when DEAPTH_HOME is set, use it as the base root (isolation/testing without polluting the global). */
export function profileBase(): string {
  return resolveProfileBase()
}

/** Multi-profile root: `<base>/profiles/<name>`. */
export function profilesRoot(): string {
  return join(profileBase(), 'profiles')
}

/** Data directory for the given profile (isolated profiles read homeDir from profile.json; default = base root). */
export function profileDataHome(name: string): string {
  if (!name || name === 'default') return profileBase()
  return resolveProfileHome(name).home
}

/** Records directory for the given profile (`<base>/profiles/<name>`; also the data directory for non-isolated profiles). */
export function profileRecordDir(name: string): string {
  return join(profilesRoot(), name)
}

/** Current sticky profile name (`<base>/profiles/active.json`; missing/default means the main home). */
export function activeProfile(): string {
  return readActiveProfile(profileBase())
}

/** Set the sticky profile ('default' clears it). */
export function setActiveProfile(name: string): void {
  writeActiveProfile(name, profileBase())
}

/** Workspace registry file: `<home>/workspace/workspaces.json` (same path as the registry service; no state files scattered at the root). */
export function workspaceRegistryFile(home = deapthHome()): string {
  return join(home, 'workspace', 'workspaces.json')
}

/**
 * deapth data directory: `DEAPTH_HOME` override → sticky profile (`~/.deapth/profiles/<name>`) → `~/.deapth`.
 * Matches Hermes profile semantics: a profile is an independent set of config/sessions/skills/memories.
 */
export function deapthHome(): string {
  const base = profileBase()
  const envProfile = process.env.DEAPTH_PROFILE?.trim()
  if (envProfile && envProfile !== 'default') return profileDataHome(envProfile)
  const profile = activeProfile()
  if (profile && profile !== 'default') return profileDataHome(profile)
  return base
}

export function configPath(): string {
  return join(deapthHome(), 'config.yaml')
}

export function themesDir(): string {
  return join(deapthHome(), 'themes')
}

/**
 * Materialize the built-in theme template to ~/.deapth/themes/<name>.yaml (for the user to edit directly).
 * By default only fills in missing files and never overwrites user edits; force=true rewrites the built-in template.
 * Returns the paths written this run.
 */
export function ensureBuiltinThemeFiles(force = false): string[] {
  const dir = themesDir()
  const written: string[] = []
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    return written
  }
  for (const name of THEME_PRESET_IDS) {
    const file = join(dir, `${name}.yaml`)
    if (!force && existsSync(file)) continue
    try {
      writeFileSync(file, renderBuiltinThemeFile(name), { encoding: 'utf8', flag: force ? 'w' : 'wx' })
      written.push(file)
    } catch {
      // Concurrent creation or permission issue: ignore, the built-in theme still works
    }
  }
  return written
}

async function readConfig(): Promise<Record<string, unknown>> {
  const p = configPath()
  if (!existsSync(p)) return {}
  const raw = await readFile(p, 'utf8')
  if (!raw.trim()) return {}
  const parsed = parse(raw)
  return (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>
}

function getAt(obj: Record<string, unknown>, key: string): unknown {
  const parts = key.split('.').filter(Boolean)
  let cur: unknown = obj
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

function setAt(obj: Record<string, unknown>, key: string, value: unknown): void {
  const parts = key.split('.').filter(Boolean)
  let cur: Record<string, unknown> = obj
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]
    const next = cur[part]
    if (next === null || typeof next !== 'object' || Array.isArray(next)) {
      cur[part] = {}
    }
    cur = cur[part] as Record<string, unknown>
  }
  cur[parts[parts.length - 1]] = value
}

/** Under the v2 grouped layout, legacy dotted key → canonical path (CLI commands still accept model.model / i18n.locale etc.). */
const V2_PATH_ALIASES: Record<string, readonly string[]> = {
  i18n: ['runtime', 'i18n'], logging: ['runtime', 'logging'], theme: ['runtime', 'theme'], display: ['runtime', 'display'],
  workspace: ['runtime', 'workspace'], cron: ['runtime', 'cron'], plugins: ['runtime', 'plugins'],
  model_providers: ['model', 'providers'], fallback: ['model', 'fallback'], credential_pool: ['model', 'credential_pool'],
  compression: ['agent', 'compression'], slash: ['agent', 'slash'], plan: ['agent', 'plan'],
  self_improve: ['agent', 'self_improve'], delegation: ['agent', 'delegation'], acp: ['agent', 'acp'], workflow: ['agent', 'workflow'],
  tool_output: ['tools', 'output'], tool_loop_guardrails: ['tools', 'loop_guardrails'], terminal: ['tools', 'terminal'],
  code_execution: ['tools', 'code_execution'], browser: ['tools', 'browser'], web: ['tools', 'web'], mcp: ['tools', 'mcp'],
  paste: ['tools', 'paste'], attachments: ['tools', 'attachments'],
  sandbox: ['security', 'sandbox'], approvals: ['security', 'approvals'],
  skills: ['memory', 'skills'], context: ['memory', 'context'], database: ['memory', 'database'],
}
function isV2Object(obj: Record<string, unknown>): boolean {
  return Number(obj._config_version) >= CONFIG_VERSION && ['model', 'agent', 'tools', 'security', 'memory', 'runtime'].some((k) => k in obj)
}
function resolveCliConfigKey(raw: Record<string, unknown>, key: string): string {
  const parts = key.split('.').filter(Boolean)
  if (!isV2Object(raw) || !parts.length) return key
  const aliased = V2_PATH_ALIASES[parts[0]!]
  if (!aliased) return key
  return [...aliased, ...parts.slice(1)].join('.')
}

/** Value parsing: prefer JSON (boolean/number/array/object), fall back to the raw string. */
function parseValue(raw: string): unknown {
  const trimmed = raw.trim()
  try {
    return JSON.parse(trimmed)
  } catch {
    return raw
  }
}

/** `deapth config get <key>`: read a dotted path; objects/arrays print as JSON. */
export async function configGet(key: string): Promise<string> {
  const raw = await readConfig()
  const resolved = resolveCliConfigKey(raw, key)
  let value = getAt(raw, resolved)
  if (value === undefined && resolved !== key) value = getAt(raw, key)
  if (value === undefined) return ''
  if (typeof value === 'string') return value
  return JSON.stringify(value, null, 2)
}

/** Atomic config write: temp file in same dir → fsync-ish rename, 0600, cleanup on failure. */
async function atomicWriteConfig(file: string, text: string, mode = 0o600): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  try {
    await writeFile(tmp, text, { encoding: 'utf8', mode })
    try { await chmod(tmp, mode) } catch { /* best effort */ }
    await rename(tmp, file)
    try { await chmod(file, mode) } catch { /* best effort */ }
  } catch (e) {
    try { await rm(tmp, { force: true }) } catch { /* ignore */ }
    throw e
  }
}

/** `deapth config set <key> <value>`: write a dotted path; values are parsed as JSON when possible, original file comments are preserved. */
async function configSetUnlocked(key: string, rawValue: string): Promise<void> {
  const p = configPath()
  const currentRaw = await readConfig()
  const effectiveKey = resolveCliConfigKey(currentRaw, key)
  const parts = effectiveKey.split('.').filter(Boolean)
  if (parts.length === 0) throw new Error('config key must not be empty')
  const value = parseValue(rawValue)
  await mkdir(deapthHome(), { recursive: true })

  // Comment-preserving YAML edit: read the source → parseDocument and change the target key in place (other lines + comments preserved verbatim).
  // When the top level isn't a map (scalar/sequence), fall back to rebuilding (same as old behavior, discarding original content).
  let docText: string
  if (existsSync(p)) {
    const raw = await readFile(p, 'utf8')
    if (raw.trim()) {
      const doc = parseDocument(raw)
      if (doc.contents === null || isMap(doc.contents)) {
        doc.setIn(parts, value)
        docText = doc.toString()
      } else {
        docText = rebuildConfig(key, value)
      }
    } else {
      docText = rebuildConfig(key, value)
    }
  } else {
    docText = rebuildConfig(key, value)
  }
  await atomicWriteConfig(p, docText)
}

export async function configSet(key: string, rawValue: string): Promise<void> {
  const p = configPath()
  await withFileLock(`${p}.lock`, () => configSetUnlocked(key, rawValue))
}

/** Fresh/degenerate path: build from an empty object (no comments to preserve). */
function rebuildConfig(key: string, value: unknown): string {
  const obj: Record<string, unknown> = {}
  setAt(obj, key, value)
  return stringify(obj) + '\n'
}

/** `deapth config unset <key>`: delete a dotted path (preserving comments); returns whether anything was removed. */
async function configDeleteUnlocked(key: string): Promise<boolean> {
  const p = configPath()
  if (!existsSync(p)) return false
  const rawText = await readFile(p, 'utf8')
  if (!rawText.trim()) return false
  const parsedObj = (parse(rawText) ?? {}) as Record<string, unknown>
  const effectiveKey = resolveCliConfigKey(parsedObj, key)
  const parts = effectiveKey.split('.').filter(Boolean)
  if (!parts.length) return false
  const doc = parseDocument(rawText)
  if (doc.contents === null || !isMap(doc.contents)) return false
  const before = doc.toString()
  const existed = getAt(parsedObj, effectiveKey) !== undefined
  if (!existed) return false
  doc.deleteIn(parts)
  const after = doc.toString()
  if (after !== before) await atomicWriteConfig(p, after)
  return true
}

export async function configDelete(key: string): Promise<boolean> {
  const p = configPath()
  return withFileLock(`${p}.lock`, () => configDeleteUnlocked(key))
}

/** `deapth config show`: the full config.yaml source (empty string when the file doesn't exist). */
export async function configShow(): Promise<string> {
  const p = configPath()
  if (!existsSync(p)) return ''
  return readFile(p, 'utf8')
}

/** Top-level default sections filled in by `deapth config migrate` (only added when missing, never overwrite existing sections). */
const CONFIG_DEFAULTS: Record<string, unknown> = {
  _config_version: CONFIG_VERSION,
  database: { journal_mode: 'wal' },
  runtime: { nofile_soft_limit: 4096, malloc_arena_max: 4 },
  model: { provider: 'default', model: 'gpt-4o-mini' },
  // Timeout/retry tiers (with exponential backoff and credential cooldown, see config.example.yaml)
  llm: {
    api_timeout_seconds: 300,
    streaming_idle_timeout_seconds: 120,
    max_retries: 3,
    retry_base_delay_ms: 2000,
    retry_max_delay_ms: 60000,
    credential_cooldown_401_seconds: 300,
    credential_cooldown_429_seconds: 3600,
    credential_cooldown_default_seconds: 3600,
    credential_cooldown_sole_seconds: 60,
  },
  agent: { max_turns: null, enabled_toolsets: ['deapth-cli'], disabled_toolsets: [] },
  // Tool execution/probing: parallel cap + execution timeout + availability probe TTL
  tools: { max_parallel: 8, execution_timeout_seconds: 300, check_fn_ttl_ms: 30000 },
  compression: {
    enabled: true, threshold: 0.5, target_ratio: 0.2, protect_last_n: 20, tail_mode: 'lean', max_attempts: 3,
    chars_per_token: 4, summary_transcript_chars: 30000, summary_fallback_chars: 2000,
  },
  memory: { memory_enabled: true, user_profile_enabled: true, write_approval: false },
  self_improve: { enabled: true, max_lessons_per_review: 3, max_lessons: 200, max_transcript_chars: 30000 },
  delegation: { max_iterations: null, max_concurrent_children: 10, child_timeout_seconds: 0, inherit_mcp_toolsets: true, max_summary_chars: 24000, oneshot_max_children: 2 },
  approvals: { mode: 'smart', timeout: 300, cron_mode: 'approve', single_query_mode: 'deny', unattended_mode: 'deny', auto_approve: { tools: ['browser_exec'], command_patterns: [] }, command_allowlist: [] },
  terminal: { cwd: '.', timeout: 180, timeout_cap: 600, persistent_shell: true },
  code_execution: { mode: 'project', timeout: 300, max_stdout_bytes: 50000, max_buffer_bytes: 8388608 },
  mcp: { discovery_timeout: 10, connect_timeout: 30 },
  computer_use: { autostart: false, cua_telemetry: false },
  cron: { tick_interval_seconds: 60, catch_up_missed: true, script_timeout_seconds: 3600, grace_min_seconds: 120, grace_max_seconds: 7200, oneshot_grace_seconds: 120 },
  tool_output: { max_bytes: 50000, max_lines: 2000, max_line_length: 2000, max_result_chars: 100000, spillover_preview_chars: 2000 },
  logging: { level: 'INFO', max_size_mb: 5, backup_count: 3 },
  i18n: { locale: 'en' },
}

/** Locate config.example.yaml (template) relative to the running CLI or cwd. */
function findConfigTemplate(): string | null {
  const envTpl = process.env.DEAPTH_CONFIG_TEMPLATE?.trim()
  if (envTpl && existsSync(envTpl)) return envTpl
  const starts: string[] = []
  try { starts.push(dirname(fileURLToPath(import.meta.url))) } catch { /* ignore */ }
  starts.push(process.cwd())
  for (const start of starts) {
    let dir = resolve(start)
    for (let i = 0; i < 14; i++) {
      const candidate = join(dir, 'config.example.yaml')
      if (existsSync(candidate) && existsSync(join(dir, 'package.json'))) return candidate
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return null
}

/** Merge defaults into an existing YAML map without touching existing values/comments. */
function mergeMissingDefaults(doc: ReturnType<typeof parseDocument>, obj: Record<string, unknown>): void {
  const walk = (target: Record<string, unknown>, prefix: string[]) => {
    for (const [k, v] of Object.entries(target)) {
      const path = [...prefix, k]
      const cur = doc.getIn(path)
      if (cur === undefined) { doc.setIn(path, structuredClone(v)); continue }
      if (v && typeof v === 'object' && !Array.isArray(v) && cur && typeof cur === 'object' && !Array.isArray(cur)) walk(v as Record<string, unknown>, path)
    }
  }
  walk(obj, [])
}

/** `deapth config migrate`: fill in missing top-level default sections, returns the newly added keys (empty array if none). */
async function configMigrateUnlocked(): Promise<string[]> {
  const p = configPath()
  const existed = await readFile(p, 'utf8').catch(() => '')
  const templatePath = findConfigTemplate()

  // Brand-new install: seed ~/.deapth/config.yaml from config.example.yaml so the generated file
  // keeps the full annotated v2 layout/order (single source of truth for formatting).
  if (!existed.trim() && templatePath) {
    await mkdir(deapthHome(), { recursive: true })
    const tpl = await readFile(templatePath, 'utf8')
    const text = tpl.endsWith('\n') ? tpl : `${tpl}\n`
    await atomicWriteConfig(p, text)
    return ['template']
  }

  const rawObj = await readConfig()
  // Like Hermes: never rewrite a config stamped by a newer build (avoid downgrading schema/fields).
  if (Number(rawObj._config_version ?? 1) > CONFIG_VERSION) return []
  const normalized = normalizeConfigShape(rawObj).config
  const added: string[] = []
  for (const [key, def] of Object.entries(CONFIG_DEFAULTS)) {
    if (!(key in normalized)) {
      normalized[key] = structuredClone(def)
      added.push(key)
    }
  }
  const needsRewrite = added.length > 0 || Number(rawObj._config_version ?? 1) < CONFIG_VERSION || !existed.trim()
  if (!needsRewrite) return added

  if (existed.trim()) {
    try { await writeFile(`${p}.bak-${Date.now()}`, existed, 'utf8') } catch { /* backup best-effort */ }
  }
  await mkdir(deapthHome(), { recursive: true })
  const canonical = toCanonicalConfig(normalized)
  // Existing v2 configs: merge only missing defaults into the YAML Document to preserve comments,
  // user ordering and custom formatting. Legacy (v1) or non-map files fall back to canonical rewrite.
  const legacy = Number(rawObj._config_version ?? 1) < CONFIG_VERSION
  if (existed.trim() && !legacy) {
    const doc = parseDocument(existed)
    if (doc.contents !== null && isMap(doc.contents)) {
      doc.set('_config_version', CONFIG_VERSION)
      const defaultsCanonical = toCanonicalConfig({
        ...structuredClone(CONFIG_DEFAULTS),
        ...normalized,
        _config_version: CONFIG_VERSION,
      })
      mergeMissingDefaults(doc, defaultsCanonical)
      await atomicWriteConfig(p, doc.toString())
      return added
    }
  }
  await atomicWriteConfig(p, stringify(canonical) + '\n')
  return added
}

export async function configMigrate(): Promise<string[]> {
  const p = configPath()
  return withFileLock(`${p}.lock`, () => configMigrateUnlocked())
}
