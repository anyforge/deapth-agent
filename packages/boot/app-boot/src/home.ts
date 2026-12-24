import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/**
 * Resolve the deapth data dir: overridden by the `DEAPTH_HOME` env var, otherwise the platform default `~/.deapth`.
 * Adapted from the precedence of Hermes `hermes_constants.py:get_hermes_home()`.
 */
export const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/
export const RESERVED_PROFILE_NAMES = new Set(['default', 'local', 'profiles'])

/** Validate a profile name (slug, reserved names forbidden, path traversal forbidden). */
export function validateProfileName(name: string): string {
  const n = String(name ?? '').trim()
  if (!PROFILE_NAME_RE.test(n) || RESERVED_PROFILE_NAMES.has(n)) {
    throw new Error(`PROFILE_INVALID_NAME: invalid profile name '${name}' (lowercase letters/digits/._-, must not be a reserved name)`)
  }
  return n
}

/** profile base root: DEAPTH_HOME override or ~/.deapth. */
export function resolveProfileBase(): string {
  const override = process.env.DEAPTH_HOME?.trim()
  return override ? resolve(override) : join(homedir(), '.deapth')
}

/** Read an isolated profile record `<base>/profiles/<name>/profile.json` (null when missing; throws an explicit error on corruption). */
export function readProfileRecord(recordDir: string): { version: number; name?: string; isolated?: boolean; homeDir?: string } | null {
  const file = join(recordDir, 'profile.json')
  if (!existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { version?: number; name?: string; isolated?: boolean; homeDir?: string }
    if (!raw || typeof raw !== 'object' || raw.version !== 1) throw new Error(`unsupported version: ${String(raw?.version)}`)
    if (raw.homeDir !== undefined && (typeof raw.homeDir !== 'string' || !raw.homeDir.trim() || !raw.homeDir.startsWith('/'))) {
      throw new Error('homeDir must be an absolute path')
    }
    return { version: 1, ...(typeof raw.name === 'string' ? { name: raw.name } : {}), ...(raw.isolated !== undefined ? { isolated: raw.isolated === true } : {}), ...(raw.homeDir ? { homeDir: raw.homeDir } : {}) }
  } catch (e) {
    throw new Error(`PROFILE_RECORD_INVALID: cannot read profile record ${file}: ${(e as Error)?.message ?? e}`)
  }
}

/** The home dir of a profile (default → <base>; named → the record homeDir or <base>/profiles/<name>; base = DEAPTH_HOME or ~/.deapth). */
export function resolveProfileHome(name?: string, baseOverride?: string): { home: string; profileId: string; base: string; recordDir?: string; isolated?: boolean } {
  const base = baseOverride ? resolve(baseOverride) : resolveProfileBase()
  const wanted = String(name ?? '').trim()
  if (wanted && wanted !== 'default') {
    const recordDir = join(base, 'profiles', validateProfileName(wanted))
    const record = existsSync(recordDir) ? readProfileRecord(recordDir) : null
    const home = record?.homeDir ? resolve(record.homeDir) : recordDir
    return { home, profileId: wanted, base, recordDir, ...(record?.homeDir ? { isolated: true } : {}) }
  }
  return { home: base, profileId: 'default', base }
}

/** profile startup check: a named profile must already exist (record dir exists) and its data root must exist (a missing isolated-profile data root errors explicitly). */
export function assertProfileReady(home: string, profileId: string, base?: string): void {
  if (profileId === 'default') return
  const rootBase = base ?? resolveProfileBase()
  const recordDir = join(rootBase, 'profiles', profileId)
  let available = ''
  try {
    const root = join(rootBase, 'profiles')
    const names = existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : []
    available = names.length ? ` (available: ${['default', ...names].join(', ')})` : ''
  } catch { /* ignore */ }
  if (!existsSync(recordDir)) {
    throw new Error(`PROFILE_NOT_FOUND: profile '${profileId}' not found${available}; create it with: deapth profile new ${profileId}`)
  }
  if (!existsSync(home)) {
    throw new Error(`PROFILE_HOME_MISSING: profile '${profileId}' data root not found: ${home} (profile record: ${recordDir})`)
  }
}

/** sticky active-profile pointer file: `<base>/profiles/active.json` (the root keeps only core files like .env / config.yaml; state goes into its own dir). */
export function activeProfilePath(base = resolveProfileBase()): string {
  return join(base, 'profiles', 'active.json')
}

/** Read the sticky active-profile name (default/corrupt/empty → 'default'). */
export function readActiveProfile(base = resolveProfileBase()): string {
  try {
    const file = activeProfilePath(base)
    if (!existsSync(file)) return 'default'
    const raw = readFileSync(file, 'utf8').trim()
    if (!raw) return 'default'
    if (raw.startsWith('{')) {
      const doc = JSON.parse(raw) as { profile?: unknown }
      return typeof doc.profile === 'string' && doc.profile.trim() ? doc.profile.trim() : 'default'
    }
    return raw
  } catch { return 'default' }
}

/** Write the sticky active profile ('default' clears the pointer file). */
export function writeActiveProfile(name: string, base = resolveProfileBase()): void {
  const file = activeProfilePath(base)
  if (!name || name === 'default') {
    if (existsSync(file)) rmSync(file, { force: true })
    return
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, JSON.stringify({ version: 1, profile: name }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
}

export function resolveDeapthHome(): string {
  const base = resolveProfileBase()
  const envProfile = process.env.DEAPTH_PROFILE?.trim()
  if (envProfile && envProfile !== 'default') return resolveProfileHome(envProfile).home
  const active = readActiveProfile(base)
  if (active !== 'default') return resolveProfileHome(active).home
  return base
}

/** Current profile name (default or a named profile, consistent with resolveDeapthHome). */
export function resolveDeapthProfileId(): string {
  const base = resolveProfileBase()
  const envProfile = process.env.DEAPTH_PROFILE?.trim()
  if (envProfile && envProfile !== 'default') return validateProfileName(envProfile)
  const active = readActiveProfile(base)
  if (active && active !== 'default') return validateProfileName(active)
  return 'default'
}

/** Data directories of all sections (created together at boot, the foundation beyond each service's lazy creation). */
const HOME_DIRS = [
  'sessions', 'index', 'logs', 'skills', 'memories', 'plugins', 'cron',
  'checkpoints', 'mcp', 'gateway',
  // runtime state / disposable cache / approval IPC are unified under states/:
  //   states/cache/* (whole-dir cleanable), states/approvals/* (approval IPC), states/*.json (durable state)
  'states', 'states/cache', 'states/cache/spillover', 'states/cache/delegation', 'states/cache/pruned', 'states/cache/process-output', 'states/cache/exec',
  'states/approvals', 'states/approvals/responses',
  // workspace root (workspace/default, workspace/<name>, workspace/workspaces.json; managed by WorkspaceRegistry)
  'workspace',
]

/** One-time migration of the legacy top-level cache/, approvals/ and old state/ into states/ (content merged; atomic rename where possible, conflicting items keep the old file). */
function migrateLegacyStateDirs(home: string): void {
  const mergeMove = (src: string, dst: string): void => {
    try {
      if (!existsSync(src)) return
      if (!existsSync(dst)) {
        mkdirSync(dirname(dst), { recursive: true })
        renameSync(src, dst)
        return
      }
      mkdirSync(dst, { recursive: true })
      for (const e of readdirSync(src, { withFileTypes: true })) {
        const sp = join(src, e.name); const dp = join(dst, e.name)
        try {
          if (!existsSync(dp)) renameSync(sp, dp)
          else if (e.isDirectory() && statSync(dp).isDirectory()) mergeMove(sp, dp)
        } catch { /* conflicting items kept, left for manual handling */ }
      }
      try { rmSync(src, { recursive: true, force: true }) } catch { /* ignore */ }
    } catch { /* ignore */ }
  }
  mergeMove(join(home, 'state'), join(home, 'states'))
  mergeMove(join(home, 'cache'), join(home, 'states', 'cache'))
  mergeMove(join(home, 'approvals'), join(home, 'states', 'approvals'))
}

const DEFAULT_PERSONA_TEMPLATE = `# Deapth Persona\n\n## Identity\n- Who I am: name, role, scope, identity boundaries\n\n## Soul\n- Personality, values, tone, decision and collaboration principles\n\n## Rules\n- Behavior rules, safety boundaries, approval/collaboration conventions\n\n## Tools\n- Tool usage habits/constraints (optional)\n`

/** Ensure all section dirs under ~/.deapth exist (idempotent), and seed the default persona template (written only when missing). */
export function ensureDeapthHomeDirs(home: string): void {
  migrateLegacyStateDirs(home)
  for (const dir of HOME_DIRS) {
    mkdirSync(join(home, dir), { recursive: true, mode: 0o700 })
  }
  try {
    const personaDir = join(home, 'persona')
    mkdirSync(personaDir, { recursive: true, mode: 0o700 })
    const file = join(personaDir, 'persona.md')
    if (!existsSync(file)) writeFileSync(file, DEFAULT_PERSONA_TEMPLATE, { encoding: 'utf8', mode: 0o600 })
  } catch { /* a persona seed failure never blocks startup (built-in default persona used when missing) */ }
}
/**
 * Load `<home>/.env` (KEY=VALUE; skip comments/empty lines, support single/double quotes; never overwrite existing process env vars).
 * Lets `${VAR}` references in MCP headers/env and keys written by `deapth mcp set-key` take effect on the next startup.
 */
export function loadEnvFile(home: string): void {
  try {
    const file = join(home, '.env')
    if (!existsSync(file)) return
    for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
      if (!m) continue
      const key = m[1]!
      let val = (m[2] ?? '').trim()
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1)
      if (process.env[key] === undefined) process.env[key] = val
    }
  } catch { /* ignore */ }
}

/** Find the bundled skills dir upward in the repo (`<repo>/skills/`, for app-boot's lib layering, up to 6 levels). */
function findBuiltinSkillsDir(): string | null {
  let dir = import.meta.dirname ?? process.cwd()
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, 'skills')
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/**
 * Sync the bundled built-in skills (`<repo>/skills/`) into `~/.deapth/skills/`.
 * Supports category dirs `<category>/<name>/SKILL.md` (Hermes style); missing ones are copied, existing ones never overwritten.
 * Legacy flat built-in skills (`<home>/skills/<name>`) auto-migrate into the category dir when their content matches the bundled version, avoiding duplication.
 */
export function syncBuiltinSkills(home: string): void {
  const src = findBuiltinSkillsDir()
  if (!src) return
  const dst = join(home, 'skills')
  mkdirSync(dst, { recursive: true, mode: 0o700 })
  const walk = (dir: string, relParts: string[]): void => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    if (relParts.length > 0 && existsSync(join(dir, 'SKILL.md'))) {
      const rel = relParts.join('/')
      const target = join(dst, ...relParts)
      if (!existsSync(target)) {
        // legacy flat copy: move to the category path when content is identical (no duplication)
        if (relParts.length >= 2) {
          const legacy = join(dst, relParts[relParts.length - 1]!)
          try {
            if (existsSync(legacy) && readFileSync(join(legacy, 'SKILL.md'), 'utf8') === readFileSync(join(dir, 'SKILL.md'), 'utf8')) {
              mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
              renameSync(legacy, target)
              return
            }
          } catch { /* fall through to copy */ }
        }
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
        cpSync(dir, target, { recursive: true })
      }
      return
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue
      walk(join(dir, e.name), [...relParts, e.name])
    }
  }
  walk(src, [])
}
